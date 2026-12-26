package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/config"
	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/infra/events"
	"github.com/keepbuild/seewxapkg/internal/infra/persistence"
	"github.com/keepbuild/seewxapkg/internal/infra/storage"
	"github.com/keepbuild/seewxapkg/internal/pipeline/verify"
	"github.com/keepbuild/seewxapkg/tests/testutil"
)

func TestDetermineFinalStatusCompleted(t *testing.T) {
	status, code, _ := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: true, PageCount: 1},
		&verify.ArtifactVerifyResult{Success: true, VerifierPassed: true, TotalPages: 1, PageTriplets: 1},
		false,
	)
	if status != task.TaskCompleted || code != "" {
		t.Fatalf("expected completed, got %s code=%s", status, code)
	}
}

func TestDetermineFinalStatusPartialWhenDecompileHasGap(t *testing.T) {
	status, _, _ := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: true, PageCount: 1},
		&verify.ArtifactVerifyResult{Success: true, VerifierPassed: true, TotalPages: 1, PageTriplets: 1},
		true,
	)
	if status != task.TaskPartial {
		t.Fatalf("expected partial, got %s", status)
	}
}

func TestDetermineFinalStatusFailedOnCriticalArtifacts(t *testing.T) {
	status, code, _ := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: true, PageCount: 1},
		&verify.ArtifactVerifyResult{Success: false, CriticalFailure: true},
		false,
	)
	if status != task.TaskFailed || code == "" {
		t.Fatalf("expected failed with code, got %s code=%s", status, code)
	}
}

func TestDetermineFinalStatusPartialWhenManifestHasMissingPageArtifacts(t *testing.T) {
	status, code, _ := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: false, PageCount: 2, MissingPages: []string{"pages/missing"}},
		&verify.ArtifactVerifyResult{Success: false, TotalPages: 2},
		true,
	)
	if status != task.TaskPartial || code != "" {
		t.Fatalf("expected truthful partial delivery, got %s code=%s", status, code)
	}
}

func TestDetermineFinalStatusPartialOnWXMLQualityFailureWithoutDeepRecovery(t *testing.T) {
	status, code, message := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: true, PageCount: 1},
		&verify.ArtifactVerifyResult{Success: false, WXMLQualityPassed: false, WXMLQualityIssueFiles: 1, TotalPages: 1, WXMLFiles: 5},
		false,
	)
	if status != task.TaskPartial || code != "" {
		t.Fatalf("WXML quality failure must be reported truthfully, got %s code=%s", status, code)
	}
	if strings.Contains(message, "深度恢复") || !strings.Contains(message, "需检查") {
		t.Fatalf("shallow quality failure message is misleading: %q", message)
	}
}

func TestDetermineFinalStatusPartialWhenShallowExtractionFailsVerification(t *testing.T) {
	// Verification grades the merged tree independently of the decompile
	// toggle: a tree that fails verification (e.g. wxml=0) must not be
	// reported as completed just because deep recovery was not requested.
	status, code, message := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: true, PageCount: 1},
		&verify.ArtifactVerifyResult{Success: false, WXMLQualityPassed: true, TotalPages: 1, WXMLFiles: 1},
		false,
	)
	if status != task.TaskPartial || code != "" {
		t.Fatalf("shallow extraction that fails verification must be partial, got %s code=%s", status, code)
	}
	if !strings.Contains(message, "需检查") {
		t.Fatalf("expected generic partial message, got %q", message)
	}
}

func TestDetermineFinalStatusExplicitMessageWhenWXMLMissing(t *testing.T) {
	status, _, message := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: true, PageCount: 3},
		&verify.ArtifactVerifyResult{Success: false, TotalPages: 3, WXMLFiles: 0},
		false,
	)
	if status != task.TaskPartial {
		t.Fatalf("expected partial, got %s", status)
	}
	if !strings.Contains(message, "WXML") {
		t.Fatalf("wxml=0 partial must name the missing template type, got %q", message)
	}
}

func TestDetermineFinalStatusFailsWhenNoManifestPagesRecovered(t *testing.T) {
	status, code, _ := determineFinalStatus(

		&verify.ManifestVerifyResult{Success: false, PageCount: 0},
		&verify.ArtifactVerifyResult{},
		true,
	)
	if status != task.TaskFailed || code != "manifest_incomplete" {
		t.Fatalf("expected manifest failure, got %s code=%s", status, code)
	}
}

func TestDetermineFinalStatusBoundaryMatrix(t *testing.T) {
	for _, manifestPresent := range []bool{false, true} {
		for _, pageCount := range []int{0, 1} {
			for _, manifestSuccess := range []bool{false, true} {
				for _, artifactPresent := range []bool{false, true} {
					for _, artifactSuccess := range []bool{false, true} {
						for _, criticalFailure := range []bool{false, true} {
							for _, decompilePartial := range []bool{false, true} {
								for _, qualityIssues := range []int{0, 1} {
									var manifest *verify.ManifestVerifyResult
									if manifestPresent {
										manifest = &verify.ManifestVerifyResult{Success: manifestSuccess, PageCount: pageCount}
									}
									var artifacts *verify.ArtifactVerifyResult
									if artifactPresent {
										artifacts = &verify.ArtifactVerifyResult{
											Success: artifactSuccess, CriticalFailure: criticalFailure,
											WXMLQualityIssueFiles: qualityIssues,
										}
									}
									status, code, message := determineFinalStatus(manifest, artifacts, decompilePartial)
									if !status.IsTerminal() {
										t.Fatalf("nonterminal result for inputs m=%v pages=%d ms=%v a=%v as=%v critical=%v partial=%v issues=%d", manifestPresent, pageCount, manifestSuccess, artifactPresent, artifactSuccess, criticalFailure, decompilePartial, qualityIssues)
									}
									missingManifest := !manifestPresent || pageCount == 0
									if missingManifest && (status != task.TaskFailed || code != "manifest_incomplete") {
										t.Fatalf("missing manifest result=(%s,%q), want failed/manifest_incomplete", status, code)
									}
									if !missingManifest && artifacts != nil && artifacts.CriticalFailure && (status != task.TaskFailed || code != "artifact_critical") {
										t.Fatalf("critical artifact result=(%s,%q), want failed/artifact_critical", status, code)
									}
									if status == task.TaskCompleted && (!manifest.Success || artifacts == nil || !artifacts.Success || decompilePartial || qualityIssues > 0 || criticalFailure || code != "") {
										t.Fatalf("completed with failing inputs or error code: status=%s code=%q message=%q", status, code, message)
									}
									if status == task.TaskPartial && code != "" {
										t.Fatalf("partial status has error code %q", code)
									}
								}
							}
						}
					}
				}
			}
		}
	}
}

func TestRunTaskPersistsFailedStateAfterPanic(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	now := time.Now()
	queued := &task.Task{ID: "panic-task", Status: task.TaskQueued, CreatedAt: now, UpdatedAt: now}
	if err := repo.Create(context.Background(), queued); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
	}, repo, nil, nil)

	if err := service.RunTask(context.Background(), queued.ID); err == nil {
		t.Fatal("expected recovered panic to return an error")
	}
	stored, err := repo.Get(context.Background(), queued.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != task.TaskFailed {
		t.Fatalf("status = %s, want failed", stored.Status)
	}
	if stored.ErrorCode == nil || *stored.ErrorCode != "internal_panic" {
		t.Fatalf("errorCode = %v, want internal_panic", stored.ErrorCode)
	}
}

func TestCollectArtifactFilesPreservesHigherConfidenceSource(t *testing.T) {
	sourceDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(sourceDir, "app.json"), []byte(`{"pages":["index"]}`), 0644); err != nil {
		t.Fatal(err)
	}
	files := collectArtifactFiles(sourceDir, []task.ArtifactFile{
		{Path: "src/app.json", Kind: "json", Source: "manifest"},
		{Path: "src/app.json", Kind: "json", Source: "fallback"},
	})
	if len(files) != 1 || files[0].Source != "manifest" {
		t.Fatalf("unexpected provenance: %#v", files)
	}
}

func TestFinalizeFailureKeepsRawCauseInternallyAndPublishesSafeEvent(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	broker := events.NewBroker()
	now := time.Now()
	current := &task.Task{
		ID:        "failure-path-task",
		Status:    task.TaskQueued,
		CreatedAt: now,
		UpdatedAt: now,
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{
		TempDir:   t.TempDir(),
		OutputDir: t.TempDir(),
	}, repo, broker, nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.SaveAppIDSecret(dirs, "wx0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(dirs), []byte("private package"), 0600); err != nil {
		t.Fatal(err)
	}
	broker.Create(current.ID)
	eventStream, _, cancel, err := broker.Subscribe(current.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	rawMessage := "读取 /data/tasks/failure-path-task/input.wxapkg 失败"
	rawCause := errors.New("write /data/output/failure-path-task.zip; inspect /Users/person/private/app.js")

	err = service.finalizeTask(context.Background(), current, task.TaskFailed, "test_failed", rawMessage, rawCause)
	if !errors.Is(err, rawCause) {
		t.Fatalf("finalizeTask error = %v, want original cause", err)
	}
	for _, secret := range []string{"/data/output", "/Users"} {
		if !strings.Contains(err.Error(), secret) {
			t.Fatalf("internal error lost raw cause %q: %v", secret, err)
		}
	}

	stored, err := repo.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.ErrorMessage == nil || stored.CurrentMessage != *stored.ErrorMessage {
		t.Fatalf("persisted task did not retain only the safe failure message: %#v", stored)
	}
	for _, secret := range []string{"/data/tasks", "/data/output", "/Users"} {
		if strings.Contains(stored.CurrentMessage, secret) || strings.Contains(*stored.ErrorMessage, secret) {
			t.Fatalf("persisted terminal state exposed %q: %#v", secret, stored)
		}
	}
	if stored.FailureCause == nil {
		t.Fatalf("persisted failed task lost its failure cause: %#v", stored)
	}
	if !strings.Contains(*stored.FailureCause, "write") || !strings.Contains(*stored.FailureCause, "inspect") {
		t.Fatalf("failureCause should retain the diagnostic text, got %q", *stored.FailureCause)
	}
	for _, secret := range []string{"/data/tasks", "/data/output", "/Users"} {
		if strings.Contains(*stored.FailureCause, secret) {
			t.Fatalf("persisted failureCause exposed %q: %#v", secret, stored)
		}
	}
	if _, err := os.Stat(storage.AppIDSecretPath(dirs)); !os.IsNotExist(err) {
		t.Fatalf("terminal task retained AppID secret: %v", err)
	}
	if _, err := os.Stat(dirs.InputDir); !os.IsNotExist(err) {
		t.Fatalf("terminal task retained uploaded input: %v", err)
	}
	longCause := errors.New(strings.Repeat("深层原因 ", 400))
	extended := &task.Task{ID: "long-cause-task", Status: task.TaskQueued, CreatedAt: now, UpdatedAt: now}
	extendedDirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, extended.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.SaveAppIDSecret(extendedDirs, "wxfedcba9876543210"); err != nil {
		t.Fatal(err)
	}
	_ = service.finalizeTask(context.Background(), extended, task.TaskFailed, "test_failed", rawMessage, longCause)
	extendedStored, err := repo.Get(context.Background(), extended.ID)
	if err == nil && extendedStored.FailureCause != nil {
		if runes := []rune(*extendedStored.FailureCause); len(runes) > 500 {
			t.Fatalf("failureCause not truncated to 500 runes: %d", len(runes))
		}
	}
	event, ok := <-eventStream
	if !ok || event.Type != "error" {
		t.Fatalf("terminal event was not delivered before stream removal: %#v ok=%v", event, ok)
	}
	if _, ok := <-eventStream; ok {
		t.Fatal("terminal event stream remained open")
	}
	for _, value := range []string{event.Message, event.Error} {
		for _, secret := range []string{"/data/tasks", "/data/output", "/Users"} {
			if strings.Contains(value, secret) {
				t.Fatalf("public event exposed %q: %#v", secret, event)
			}
		}
	}
	if _, _, _, err := broker.Subscribe(current.ID); !errors.Is(err, events.ErrStreamNotFound) {
		t.Fatalf("terminal stream was retained after delivery: %v", err)
	}
}

func TestFinalizePublishesCatalogEventTypeForEveryTerminalStatus(t *testing.T) {
	for _, status := range []task.TaskStatus{task.TaskCompleted, task.TaskPartial, task.TaskFailed} {
		t.Run(string(status), func(t *testing.T) {
			repo := persistence.NewMemoryTaskRepo()
			broker := events.NewBroker()
			current := &task.Task{ID: "terminal-" + string(status), Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(context.Background(), current); err != nil {
				t.Fatal(err)
			}
			service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, broker, nil)
			broker.Create(current.ID)
			stream, _, cancel, err := broker.Subscribe(current.ID)
			if err != nil {
				t.Fatal(err)
			}
			defer cancel()

			_ = service.finalizeTask(context.Background(), current, status, "", "terminal message", nil)
			event, ok := <-stream
			if !ok || event.Type != status.EventType() {
				t.Fatalf("published event = %#v ok=%v, want type %q", event, ok, status.EventType())
			}
		})
	}
}

func TestStaleFinalizerCannotOverwriteNewerTerminalVersion(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	broker := events.NewBroker()
	now := time.Now()
	stale := &task.Task{ID: "stale-finalizer", Status: task.TaskPackaging, CreatedAt: now, UpdatedAt: now}
	if err := repo.Create(context.Background(), stale); err != nil {
		t.Fatal(err)
	}
	broker.Create(stale.ID)
	stream, _, cancel, err := broker.Subscribe(stale.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, broker, nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, stale.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.SaveAppIDSecret(dirs, "wx0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(dirs), []byte("keep for retry"), 0600); err != nil {
		t.Fatal(err)
	}
	newer := stale.Clone()
	newer.Status = task.TaskCompleted
	newer.UpdatedAt = now.Add(time.Second)
	newer.CompletedAt = &newer.UpdatedAt
	if updated, err := repo.UpdateIfVersion(context.Background(), stale.Version(), newer); err != nil || !updated {
		t.Fatalf("install newer terminal state updated=%v err=%v", updated, err)
	}
	if err := service.finalizeTask(context.Background(), stale, task.TaskFailed, "old_failure", "陈旧失败消息", errors.New("old cause")); err == nil {
		t.Fatal("stale finalizer must lose its version CAS")
	}
	persisted, err := repo.Get(context.Background(), stale.ID)
	if err != nil {
		t.Fatal(err)
	}
	if persisted.Status != task.TaskCompleted || persisted.ErrorCode != nil || persisted.CurrentMessage == "陈旧失败消息" {
		t.Fatalf("stale finalizer replaced newer terminal state: %#v", persisted)
	}
	if _, err := os.Stat(storage.AppIDSecretPath(dirs)); err != nil {
		t.Fatalf("stale finalizer deleted retry AppID secret: %v", err)
	}
	if data, err := os.ReadFile(storage.InputFilePath(dirs)); err != nil || string(data) != "keep for retry" {
		t.Fatalf("stale finalizer changed retry input: data=%q err=%v", data, err)
	}
	select {
	case event := <-stream:
		t.Fatalf("stale finalizer published terminal event: %#v", event)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestRunTaskResetsDerivedWorkspaceBeforeRetryClaim(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	now := time.Now()
	current := &task.Task{ID: "retry-reset", Status: task.TaskClassifying, CreatedAt: now, UpdatedAt: now}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	stalePath := filepath.Join(dirs.SourceDir, "stale-result.js")
	if err := os.WriteFile(stalePath, []byte("stale"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := storage.SaveAppIDSecret(dirs, "wx0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(dirs), []byte("invalid package"), 0600); err != nil {
		t.Fatal(err)
	}

	// A retry can persist queued before the derived-workspace reset. Simulate a
	// crash at that point by delivering the queued task again. Reset must still
	// happen before the next attempt reads the preserved input.
	queued := current.Clone()
	queued.Status = task.TaskQueued
	if updated, err := repo.Retry(context.Background(), current.Version(), queued); err != nil || !updated {
		t.Fatalf("simulate crash-after-claim updated=%v err=%v", updated, err)
	}
	if err := service.RunTask(context.Background(), current.ID); err == nil {
		t.Fatal("expected invalid input to fail")
	}
	if _, err := os.Stat(stalePath); !os.IsNotExist(err) {
		t.Fatalf("stale derived output survived task restart: %v", err)
	}
	if _, err := os.Stat(storage.AppIDSecretPath(dirs)); err == nil {
		t.Fatal("failed task did not clean up app ID secret")
	}
}

func TestRunTaskFinalizesWhenStagePersistenceReturnsIOError(t *testing.T) {
	base := persistence.NewMemoryTaskRepo()
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, base, events.NewBroker(), nil)
	current := &task.Task{ID: "stage-io-error", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := base.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	repo := stageUpdateFailRepo{Repository: base, err: errors.New("disk write failed")}
	service.repo = repo
	err := service.beginStage(context.Background(), current, task.TaskClassifying, 5, "classify")
	if err == nil {
		t.Fatal("expected stage persistence error")
	}
	if finalizeErr := service.markFailed(context.Background(), current, "stage_io_error", "stage persistence failed", err); finalizeErr == nil {
		t.Fatal("expected stage persistence error to be returned")
	}
	stored, err := base.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != task.TaskFailed || stored.ErrorCode == nil || *stored.ErrorCode != "stage_io_error" {
		t.Fatalf("I/O failure did not reach terminal failure state: %#v", stored)
	}
}

type stageUpdateFailRepo struct {
	task.Repository
	err error
}

func (r stageUpdateFailRepo) UpdateIfVersion(context.Context, task.TaskVersion, *task.Task) (bool, error) {
	return false, r.err
}

func TestRunTaskFinalizesWhenFinishStagePersistenceReturnsIOError(t *testing.T) {
	base := persistence.NewMemoryTaskRepo()
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, base, events.NewBroker(), nil)
	current := &task.Task{ID: "finish-stage-io-error", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := base.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	// Arrange a valid run through a purpose-built repository that fails only the
	// first UpdateIfVersion call to finishStage; beginStage uses the normal repo.
	service.repo = &failNthUpdateRepo{Repository: base, failAt: 2, err: errors.New("disk write failed")}
	if err := service.beginStage(context.Background(), current, task.TaskClassifying, 5, "classifying"); err != nil {
		t.Fatalf("beginStage failed: %v", err)
	}
	if err := service.finishStage(context.Background(), current, string(task.TaskClassifying), true, false, "classified", nil, nil); err == nil {
		t.Fatal("expected finishStage persistence error")
	}
	if len(current.StageResults) != 0 {
		t.Fatalf("finishStage did not restore snapshot: %#v", current.StageResults)
	}
	if finalizeErr := service.markFailed(context.Background(), current, "finish_stage_io_error", "finish stage persistence failed", errors.New("finish stage I/O")); finalizeErr == nil {
		t.Fatal("markFailed should preserve the original processing error")
	}
	stored, err := base.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != task.TaskFailed || stored.ErrorCode == nil || *stored.ErrorCode != "finish_stage_io_error" {
		t.Fatalf("finishStage I/O failure did not reach terminal state: %#v", stored)
	}
}

type failNthUpdateRepo struct {
	task.Repository
	mu     sync.Mutex
	calls  int
	failAt int
	err    error
}

func (r *failNthUpdateRepo) UpdateIfVersion(ctx context.Context, expected task.TaskVersion, next *task.Task) (bool, error) {
	r.mu.Lock()
	r.calls++
	call := r.calls
	r.mu.Unlock()
	if call == r.failAt {
		return false, r.err
	}
	return r.Repository.UpdateIfVersion(ctx, expected, next)
}

func TestRunTaskFinalizesWhenPackageProfilePersistenceReturnsIOError(t *testing.T) {
	base := persistence.NewMemoryTaskRepo()
	repo := &failNthUpdateRepo{Repository: base, failAt: 3, err: errors.New("profile disk write failed")}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, events.NewBroker(), nil)
	current := &task.Task{ID: "profile-stage-io-error", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(mustTaskDirs(t, service.cfg.TempDir, current.ID)), []byte("invalid package"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := service.RunTask(context.Background(), current.ID); err == nil {
		t.Fatal("expected package profile persistence error")
	}
	stored, err := base.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != task.TaskFailed || stored.ErrorCode == nil || *stored.ErrorCode != "profile_persist_failed" {
		t.Fatalf("profile persistence error did not finalize task: %#v", stored)
	}
	if stored.PackageProfile != nil {
		t.Fatalf("persisted task retained unpersisted package profile: %#v", stored.PackageProfile)
	}
}

func mustTaskDirs(t *testing.T, base, taskID string) storage.TaskDirs {
	t.Helper()
	dirs, err := storage.EnsureTaskDirs(base, taskID)
	if err != nil {
		t.Fatal(err)
	}
	return dirs
}

func TestRunTaskFinalizesWhenFormattingStageClaimReturnsIOError(t *testing.T) {
	base := persistence.NewMemoryTaskRepo()
	current := &task.Task{ID: "format-stage-io-error", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := base.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	repo := &failNthUpdateRepo{Repository: base, failAt: 1, err: errors.New("format claim disk write failed")}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, events.NewBroker(), nil)
	if err := service.beginFormattingStage(context.Background(), current); err == nil {
		t.Fatal("expected formatting stage claim error")
	}
	stored, err := base.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Status != task.TaskFailed || stored.ErrorCode == nil || *stored.ErrorCode != "format_stage_claim_failed" {
		t.Fatalf("formatting claim I/O error did not finalize task: %#v", stored)
	}
}

func TestRunTaskWaitsForWorkspaceOwnerBeforeCleanup(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	now := time.Now()
	current := &task.Task{ID: "fenced-worker", Status: task.TaskCompleted, CreatedAt: now, UpdatedAt: now}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.SaveAppIDSecret(dirs, "wx0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(dirs), []byte("new retry input"), 0600); err != nil {
		t.Fatal(err)
	}
	unlock, err := storage.LockTaskWorkspace(context.Background(), service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- service.RunTask(context.Background(), current.ID) }()
	select {
	case err := <-done:
		t.Fatalf("RunTask bypassed active workspace lease: %v", err)
	case <-time.After(75 * time.Millisecond):
	}
	if data, err := os.ReadFile(storage.InputFilePath(dirs)); err != nil || string(data) != "new retry input" {
		t.Fatalf("duplicate delivery changed active input: data=%q err=%v", data, err)
	}
	unlock()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("RunTask did not acquire released workspace lease")
	}
	if _, err := os.Stat(dirs.InputDir); !os.IsNotExist(err) {
		t.Fatalf("terminal cleanup did not run after owner released lease: %v", err)
	}
}

func TestUnpackDoesNotWriteWhenStageClaimFails(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	stale := &task.Task{ID: "stale-unpack", Status: task.TaskDecrypting, UpdatedAt: time.Now()}
	if err := repo.Create(context.Background(), stale); err != nil {
		t.Fatal(err)
	}
	newer := stale.Clone()
	newer.Status = task.TaskCompleted
	if err := repo.Update(context.Background(), newer); err != nil {
		t.Fatal(err)
	}
	output := filepath.Join(t.TempDir(), "output")
	service := NewCompileService(&config.Config{TempDir: t.TempDir()}, repo, events.NewBroker(), nil)
	data := testutil.MustBuildWxapkg(map[string]string{"app.js": "App({})"})
	if _, err := service.unpack(context.Background(), stale, data, output); err == nil {
		t.Fatal("expected stale stage claim to fail")
	}
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Fatalf("stale worker wrote output: %v", err)
	}
}

func TestFinalizeReportFailureDoesNotDeleteRetryInputs(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	now := time.Now()
	current := &task.Task{
		ID:              "report-write-failure",
		Status:          task.TaskPackaging,
		ArtifactSummary: &task.ArtifactSummary{FileCount: 1, Files: []task.ArtifactFile{{Path: "src/app.js", Kind: "js", Source: "native"}}},
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir(), ReportEnabled: true}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.SaveAppIDSecret(dirs, "wx0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(dirs), []byte("retryable package"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dirs.ReportsDir, "artifacts.json"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := service.finalizeTask(context.Background(), current, task.TaskCompleted, "", "done", nil); err == nil {
		t.Fatal("expected report persistence failure")
	}
	if _, err := os.Stat(storage.AppIDSecretPath(dirs)); err != nil {
		t.Fatalf("finalization failure deleted retry credential: %v", err)
	}
	if data, err := os.ReadFile(storage.InputFilePath(dirs)); err != nil || string(data) != "retryable package" {
		t.Fatalf("finalization failure removed or changed retry input: data=%q err=%v", data, err)
	}
	persisted, err := repo.Get(context.Background(), current.ID)
	if err != nil || persisted.Status != task.TaskPackaging {
		t.Fatalf("failed transaction changed persisted task: task=%#v err=%v", persisted, err)
	}
}

func TestFinalizeReportsFailureWhenInputCleanupFails(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	broker := events.NewBroker()
	now := time.Now()
	current := &task.Task{ID: "cleanup-failure-event", Status: task.TaskPackaging, CreatedAt: now, UpdatedAt: now}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, repo, broker, nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(storage.InputFilePath(dirs), []byte("retained input"), 0600); err != nil {
		t.Fatal(err)
	}
	broker.Create(current.ID)
	stream, _, cancel, err := broker.Subscribe(current.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	service.removeInput = func(storage.TaskDirs) error { return errors.New("cleanup failed") }

	if err := service.finalizeTask(context.Background(), current, task.TaskCompleted, "", "done", nil); err == nil {
		t.Fatal("expected input cleanup failure")
	}
	select {
	case event := <-stream:
		if event.Type != task.TaskFailed.EventType() || event.ErrorCode != "input_cleanup_failed" {
			t.Fatalf("terminal event = %#v, want input cleanup failure", event)
		}
	case <-time.After(time.Second):
		t.Fatal("terminal event was not published after cleanup failure")
	}
	persisted, err := repo.Get(context.Background(), current.ID)
	if err != nil || persisted.Status != task.TaskFailed || persisted.ErrorCode == nil || *persisted.ErrorCode != "input_cleanup_failed" {
		t.Fatalf("cleanup failure not persisted: task=%#v err=%v", persisted, err)
	}
	if data, err := os.ReadFile(storage.InputFilePath(dirs)); err != nil || string(data) != "retained input" {
		t.Fatalf("cleanup failure test did not preserve input: data=%q err=%v", data, err)
	}
}

func TestBeginStageRejectsTerminalStatus(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	broker := events.NewBroker()
	current := &task.Task{ID: "terminal-stage", Status: task.TaskQueued, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	broker.Create(current.ID)
	stream, _, cancel, err := broker.Subscribe(current.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()

	service := NewCompileService(&config.Config{TempDir: t.TempDir()}, repo, broker, nil)
	if service.beginStage(context.Background(), current, task.TaskCompleted, 99, "invalid terminal stage") == nil {
		t.Fatal("beginStage accepted a terminal status")
	}
	if current.Status != task.TaskQueued {
		t.Fatalf("task status changed to %q", current.Status)
	}
	select {
	case event := <-stream:
		t.Fatalf("terminal stage published an event: %#v", event)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestBeginStageRejectsTransitionsOutOfEveryTerminalState(t *testing.T) {
	for _, terminal := range []task.TaskStatus{task.TaskCompleted, task.TaskPartial, task.TaskFailed} {
		t.Run(string(terminal), func(t *testing.T) {
			repo := persistence.NewMemoryTaskRepo()
			broker := events.NewBroker()
			current := &task.Task{ID: "terminal-source", Status: terminal, CreatedAt: time.Now(), UpdatedAt: time.Now()}
			if err := repo.Create(context.Background(), current); err != nil {
				t.Fatal(err)
			}
			broker.Create(current.ID)
			stream, _, cancel, err := broker.Subscribe(current.ID)
			if err != nil {
				t.Fatal(err)
			}
			defer cancel()
			service := NewCompileService(&config.Config{TempDir: t.TempDir()}, repo, broker, nil)
			if service.beginStage(context.Background(), current, task.TaskClassifying, 5, "illegal regression") == nil {
				t.Fatal("beginStage accepted a transition from a terminal state")
			}
			if current.Status != terminal {
				t.Fatalf("terminal status changed to %q", current.Status)
			}
			select {
			case event := <-stream:
				t.Fatalf("terminal state regression published event: %#v", event)
			case <-time.After(50 * time.Millisecond):
			}
		})
	}
}

func TestBeginStageRejectsStaleSnapshotWhenPersistedTaskIsTerminal(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	broker := events.NewBroker()
	staleWorkerTask := &task.Task{ID: "stale-worker", Status: task.TaskRecoveringJS, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	if err := repo.Create(context.Background(), staleWorkerTask); err != nil {
		t.Fatal(err)
	}
	terminalSnapshot := staleWorkerTask.Clone()
	terminalSnapshot.Status = task.TaskCompleted
	terminalSnapshot.CompletedAt = ptrTime(time.Now())
	if err := repo.Update(context.Background(), terminalSnapshot); err != nil {
		t.Fatal(err)
	}
	broker.Create(staleWorkerTask.ID)
	stream, _, cancel, err := broker.Subscribe(staleWorkerTask.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	service := NewCompileService(&config.Config{TempDir: t.TempDir()}, repo, broker, nil)
	if service.beginStage(context.Background(), staleWorkerTask, task.TaskPackaging, 94, "stale stage") == nil {
		t.Fatal("stale worker snapshot started a stage after terminal persistence")
	}
	persisted, err := repo.Get(context.Background(), staleWorkerTask.ID)
	if err != nil {
		t.Fatal(err)
	}
	if persisted.Status != task.TaskCompleted {
		t.Fatalf("persisted terminal state regressed to %q", persisted.Status)
	}
	select {
	case event := <-stream:
		t.Fatalf("stale worker published progress after completion: %#v", event)
	case <-time.After(50 * time.Millisecond):
	}
}

func ptrTime(value time.Time) *time.Time {
	return &value
}

func TestRecoverDecompileSkipsFallbackWhenMainRuntimeEntryIsMissing(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	current := &task.Task{
		ID:               "fallback-runtime-guard",
		Status:           task.TaskQueued,
		RequestedOptions: task.RequestedOptions{Decompile: true},
		CreatedAt:        time.Now(),
		UpdatedAt:        time.Now(),
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{
		TempDir:                t.TempDir(),
		NativeRecoverEnabled:   false,
		FallbackRecoverEnabled: true,
	}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}

	normalized := &pkg.NormalizedPackage{
		Pages:   []pkg.PageIR{{Path: "pages/home/index"}},
		Scripts: []pkg.ScriptIR{{Path: "pages/home/index.js", Content: "Page({})", Source: "native"}},
	}
	_, fallbackUsed, partial, err := service.recoverDecompile(context.Background(), current, normalized, []byte("pkg"), dirs)
	if err != nil {
		t.Fatalf("recoverDecompile returned error: %v", err)
	}
	if fallbackUsed || !partial {
		t.Fatalf("runtime guard result fallbackUsed=%v partial=%v, want false/true", fallbackUsed, partial)
	}
	if _, statErr := os.Stat(filepath.Join(dirs.RootDir, "fallback")); !os.IsNotExist(statErr) {
		t.Fatalf("fallback workspace should not be created for missing runtime: %v", statErr)
	}
	persisted, err := repo.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	foundStage, foundDiagnostic := false, false
	for _, stage := range persisted.StageResults {
		if stage.Stage != string(task.TaskFallbackRecovering) {
			continue
		}
		foundStage = stage.Metrics["engine"] == "runtime-guard"
		for _, diagnostic := range stage.Diagnostics {
			if diagnostic.Code == "recover.fallback.runtime_missing" {
				foundDiagnostic = true
			}
		}
	}
	if !foundStage || !foundDiagnostic {
		t.Fatalf("expected runtime-guard stage and diagnostic, got %+v", persisted.StageResults)
	}
}

func TestRecoverDecompileRunsFallbackWhenSubpackageMarkerCoexistsWithMainRuntime(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	current := &task.Task{
		ID:               "fallback-subpackage-main-runtime",
		Status:           task.TaskQueued,
		RequestedOptions: task.RequestedOptions{Decompile: true},
		CreatedAt:        time.Now(),
		UpdatedAt:        time.Now(),
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{
		TempDir:                t.TempDir(),
		NativeRecoverEnabled:   false,
		FallbackRecoverEnabled: true,
	}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	fallbackDir := filepath.Join(dirs.RootDir, "fallback")
	if err := os.MkdirAll(filepath.Join(fallbackDir, "input.wxapkg"), 0700); err != nil {
		t.Fatal(err)
	}

	normalized := &pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{IsSubPackage: true, HasAppServiceJS: true},
		Pages:   []pkg.PageIR{{Path: "pages/home/index"}},
		Scripts: []pkg.ScriptIR{{Path: "pages/home/index.js", Content: "Page({})", Source: "native"}},
	}
	_, _, _, err = service.recoverDecompile(context.Background(), current, normalized, []byte("pkg"), dirs)
	if err == nil {
		t.Fatal("expected fallback input-copy failure")
	}
	if !strings.Contains(err.Error(), "is a directory") {
		t.Fatalf("fallback was skipped despite a main runtime entry: %v", err)
	}
	persisted, err := repo.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, stage := range persisted.StageResults {
		if stage.Stage != string(task.TaskFallbackRecovering) {
			continue
		}
		for _, diagnostic := range stage.Diagnostics {
			if diagnostic.Code == "recover.fallback.subpackage_requires_main" || diagnostic.Code == "recover.fallback.runtime_missing" {
				t.Fatalf("unexpected runtime guard diagnostic: %+v", diagnostic)
			}
		}
	}
}

func TestRecoverDecompileReportsDisabledFallbackWithoutRuntimeGuard(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	current := &task.Task{
		ID:               "fallback-disabled",
		Status:           task.TaskQueued,
		RequestedOptions: task.RequestedOptions{Decompile: true},
		CreatedAt:        time.Now(),
		UpdatedAt:        time.Now(),
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{
		TempDir:                t.TempDir(),
		NativeRecoverEnabled:   false,
		FallbackRecoverEnabled: false,
	}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}

	normalized := &pkg.NormalizedPackage{
		Pages:   []pkg.PageIR{{Path: "pages/home/index"}},
		Scripts: []pkg.ScriptIR{{Path: "pages/home/index.js", Content: "Page({})", Source: "native"}},
	}
	_, fallbackUsed, partial, err := service.recoverDecompile(context.Background(), current, normalized, []byte("pkg"), dirs)
	if err != nil {
		t.Fatalf("recoverDecompile returned error: %v", err)
	}
	if fallbackUsed || !partial {
		t.Fatalf("disabled fallback result fallbackUsed=%v partial=%v, want false/true", fallbackUsed, partial)
	}
	persisted, err := repo.Get(context.Background(), current.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, stage := range persisted.StageResults {
		if stage.Stage == string(task.TaskFallbackRecovering) {
			t.Fatalf("disabled fallback must not create a fallback stage: %+v", stage)
		}
		for _, diagnostic := range stage.Diagnostics {
			if diagnostic.Code == "recover.fallback.runtime_missing" {
				t.Fatalf("disabled fallback must not report missing runtime: %+v", diagnostic)
			}
		}
	}
}

func TestFallbackWorkspaceIsRemovedWhenInputCopyFails(t *testing.T) {
	repo := persistence.NewMemoryTaskRepo()
	current := &task.Task{
		ID:               "fallback-cleanup",
		Status:           task.TaskQueued,
		RequestedOptions: task.RequestedOptions{Decompile: true},
		CreatedAt:        time.Now(),
		UpdatedAt:        time.Now(),
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{
		TempDir:                t.TempDir(),
		NativeRecoverEnabled:   false,
		FallbackRecoverEnabled: true,
	}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(service.cfg.TempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	fallbackDir := filepath.Join(dirs.RootDir, "fallback")
	if err := os.MkdirAll(filepath.Join(fallbackDir, "input.wxapkg"), 0700); err != nil {
		t.Fatal(err)
	}

	normalized := &pkg.NormalizedPackage{
		Profile: pkg.PackageProfile{HasAppServiceJS: true},
		Pages:   []pkg.PageIR{{Path: "pages/home/index"}},
		Scripts: []pkg.ScriptIR{{Path: "pages/home/index.js", Content: "Page({})", Source: "native"}},
	}
	_, _, _, err = service.recoverDecompile(context.Background(), current, normalized, []byte("pkg"), dirs)
	if err == nil {
		t.Fatal("expected input-copy failure")
	}
	if !strings.Contains(err.Error(), "is a directory") {
		t.Fatalf("fallback stopped before the input-copy failure: %v", err)
	}
	if _, statErr := os.Stat(fallbackDir); !os.IsNotExist(statErr) {
		t.Fatalf("fallback workspace was retained after failure: %v", statErr)
	}
}

func TestFinalizeDeletesAppIDSecretEvenWhenRequestContextIsCanceled(t *testing.T) {
	tempDir := t.TempDir()
	repo, err := persistence.NewFileTaskRepo(filepath.Join(tempDir, "task-state"))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	current := &task.Task{ID: "canceled-finalize-task", Status: task.TaskQueued, CreatedAt: now, UpdatedAt: now}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{TempDir: tempDir, OutputDir: t.TempDir()}, repo, events.NewBroker(), nil)
	dirs, err := storage.EnsureTaskDirs(tempDir, current.ID)
	if err != nil {
		t.Fatal(err)
	}
	const appID = "wx0123456789abcdef"
	if err := storage.SaveAppIDSecret(dirs, appID); err != nil {
		t.Fatal(err)
	}
	stateData, err := os.ReadFile(filepath.Join(tempDir, "task-state", current.ID+".json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(stateData), appID) {
		t.Fatal("task state persisted the AppID secret")
	}

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if err := service.finalizeTask(canceled, current, task.TaskFailed, "canceled", "任务取消", context.Canceled); !errors.Is(err, context.Canceled) {
		t.Fatalf("finalizeTask error = %v, want context canceled", err)
	}
	if _, err := os.Stat(storage.AppIDSecretPath(dirs)); !os.IsNotExist(err) {
		t.Fatalf("canceled finalization retained AppID secret: %v", err)
	}
}
