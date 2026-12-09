package main

import (
	"archive/zip"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/infra/persistence"
	"github.com/keepbuild/seewxapkg/internal/infra/storage"
)

func newTestFileRepo(t *testing.T, path string) task.Repository {
	t.Helper()
	repo, err := persistence.NewFileTaskRepo(path)
	if err != nil {
		t.Fatal(err)
	}
	return repo
}

func TestEnvOrDefaultUsesTrimmedNonEmptyValue(t *testing.T) {
	t.Setenv("REPACK_TEST_DIR", "  /custom/path  ")
	if got := envOrDefault("REPACK_TEST_DIR", "/fallback"); got != "/custom/path" {
		t.Fatalf("envOrDefault=%q", got)
	}
	t.Setenv("REPACK_TEST_DIR", "   ")
	if got := envOrDefault("REPACK_TEST_DIR", "/fallback"); got != "/fallback" {
		t.Fatalf("blank value did not use fallback: %q", got)
	}
	if got := envOrDefault("REPACK_MISSING", "/fallback"); got != "/fallback" {
		t.Fatalf("missing value did not use fallback: %q", got)
	}
}

func TestMigrateTaskArchiveRefreshesSrcOnlyMetadataAndReports(t *testing.T) {
	ctx := context.Background()
	tempDir := t.TempDir()
	outputDir := t.TempDir()
	taskID := "11111111-1111-4111-8111-111111111111"
	repo := newTestFileRepo(t, filepath.Join(tempDir, "task-state"))
	current := migrationTask(taskID, task.TaskCompleted)
	current.UpdatedAt = time.Time{}
	if err := repo.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	dirs, err := storage.EnsureTaskDirs(tempDir, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirs.SourceDir, "app.js"), []byte("App({})"), 0600); err != nil {
		t.Fatal(err)
	}
	zipPath := filepath.Join(outputDir, taskID+".zip")
	if _, err := storage.ZipDirWithPrefixEntries(dirs.SourceDir, zipPath, "src"); err != nil {
		t.Fatal(err)
	}
	changed, err := migrateTaskArchive(ctx, repo, tempDir, outputDir, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if !changed {
		t.Fatal("src-only migration did not report metadata change")
	}
	persisted, err := repo.Get(ctx, taskID)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(zipPath)
	if err != nil || persisted.ArtifactSummary.ArchiveSize != info.Size() || !persisted.ArtifactSummary.DownloadReady {
		t.Fatalf("archive metadata not refreshed: summary=%#v err=%v", persisted.ArtifactSummary, err)
	}
	if persisted.StageResults[0].Metrics["archiveRoot"] != "src/" {
		t.Fatalf("packaging metrics not updated: %#v", persisted.StageResults[0].Metrics)
	}
	for _, reportName := range []string{"zip-manifest.json", "recovery-report.json"} {
		if _, err := os.Stat(filepath.Join(dirs.ReportsDir, reportName)); err != nil {
			t.Fatalf("%s missing: %v", reportName, err)
		}
	}
	if entries := zipEntries(t, zipPath); len(entries) != 1 || entries[0] != "src/app.js" {
		t.Fatalf("src-only entries=%v", entries)
	}
}

func TestMigrateTaskArchiveRepacksArchivesWithNonSourceEntries(t *testing.T) {
	ctx := context.Background()
	tempDir := t.TempDir()
	outputDir := t.TempDir()
	taskID := "22222222-2222-4222-8222-222222222222"
	repo := persistence.NewMemoryTaskRepo()
	current := migrationTask(taskID, task.TaskPartial)
	if err := repo.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	dirs, err := storage.EnsureTaskDirs(tempDir, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirs.SourceDir, "app.js"), []byte("App({})"), 0600); err != nil {
		t.Fatal(err)
	}
	zipPath := filepath.Join(outputDir, taskID+".zip")
	file, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	for path, content := range map[string]string{"src/app.js": "App({})", "reports/private.json": "{}"} {
		entry, err := writer.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	changed, err := migrateTaskArchive(ctx, repo, tempDir, outputDir, taskID)
	if err != nil || !changed {
		t.Fatalf("repack changed=%v err=%v", changed, err)
	}
	if entries := zipEntries(t, zipPath); len(entries) != 1 || entries[0] != "src/app.js" {
		t.Fatalf("non-source entries survived repack: %v", entries)
	}
}

func TestMigrateTaskArchiveSkipsIneligibleAndMissingTasks(t *testing.T) {
	ctx := context.Background()
	repo := persistence.NewMemoryTaskRepo()
	current := migrationTask("33333333-3333-4333-8333-333333333333", task.TaskQueued)
	if err := repo.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	changed, err := migrateTaskArchive(ctx, repo, t.TempDir(), t.TempDir(), current.ID)
	if err != nil || changed {
		t.Fatalf("ineligible task changed=%v err=%v", changed, err)
	}
	if _, err := migrateTaskArchive(ctx, repo, t.TempDir(), t.TempDir(), "missing"); err == nil {
		t.Fatal("missing task did not return an error")
	}
}

func TestMigrateTaskArchiveEmptySourcePreservesPublishedState(t *testing.T) {
	tempDir := t.TempDir()
	outputDir := t.TempDir()
	taskID := "task-empty-source"
	resultDir := filepath.Join(tempDir, taskID, "result")
	if err := os.MkdirAll(filepath.Join(resultDir, "src"), 0755); err != nil {
		t.Fatal(err)
	}
	reportsDir := filepath.Join(resultDir, "reports")
	if err := os.MkdirAll(reportsDir, 0755); err != nil {
		t.Fatal(err)
	}
	zipPath := filepath.Join(outputDir, taskID+".zip")
	wantZip := []byte("previous-published-archive")
	if err := os.WriteFile(zipPath, wantZip, 0644); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(reportsDir, "zip-manifest.json")
	wantManifest := []byte(`{"taskId":"task-empty-source","files":["legacy/app.js"]}`)
	if err := os.WriteFile(manifestPath, wantManifest, 0644); err != nil {
		t.Fatal(err)
	}
	repo := newTestFileRepo(t, filepath.Join(tempDir, "task-state"))
	current := &task.Task{
		ID:     taskID,
		Status: task.TaskCompleted,
		ArtifactSummary: &task.ArtifactSummary{
			ArchiveSize:   int64(len(wantZip)),
			DownloadReady: true,
		},
		StageResults: []task.StageResult{{
			Stage:   string(task.TaskPackaging),
			Metrics: map[string]interface{}{"archiveSize": int64(len(wantZip))},
		}},
	}
	if err := repo.Create(context.Background(), current); err != nil {
		t.Fatal(err)
	}
	wantTask, err := repo.Get(context.Background(), taskID)
	if err != nil {
		t.Fatal(err)
	}
	changed, err := migrateTaskArchive(context.Background(), repo, tempDir, outputDir, taskID)
	if err == nil || changed {
		t.Fatalf("empty source migration should fail safely: changed=%v err=%v", changed, err)
	}
	gotZip, readErr := os.ReadFile(zipPath)
	if readErr != nil || !bytes.Equal(gotZip, wantZip) {
		t.Fatalf("published ZIP changed after rejected migration: got=%q err=%v", gotZip, readErr)
	}
	gotManifest, readErr := os.ReadFile(manifestPath)
	if readErr != nil || !bytes.Equal(gotManifest, wantManifest) {
		t.Fatalf("manifest changed after rejected migration: got=%q err=%v", gotManifest, readErr)
	}
	gotTask, err := repo.Get(context.Background(), taskID)
	if err != nil || !reflect.DeepEqual(gotTask, wantTask) {
		t.Fatalf("task metadata changed after rejected migration: want=%#v got=%#v err=%v", wantTask, gotTask, err)
	}
}

func TestReadSrcOnlyEntriesRejectsUnsafeArchive(t *testing.T) {
	path := filepath.Join(t.TempDir(), "unsafe.zip")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	entry, err := writer.Create(`src/..\..\escape.js`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write([]byte("bad")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	if entries, ok := readSrcOnlyEntries(path); ok || entries != nil {
		t.Fatalf("unsafe archive accepted: %#v", entries)
	}
}

func TestMigrateTaskArchiveReplacesUnsafeArchiveFromSource(t *testing.T) {
	ctx := context.Background()
	tempDir := t.TempDir()
	outputDir := t.TempDir()
	taskID := "44444444-4444-4444-8444-444444444444"
	repo := newTestFileRepo(t, filepath.Join(tempDir, "task-state"))
	current := migrationTask(taskID, task.TaskCompleted)
	if err := repo.Create(ctx, current); err != nil {
		t.Fatal(err)
	}
	dirs, err := storage.EnsureTaskDirs(tempDir, taskID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirs.SourceDir, "app.js"), []byte("App({})"), 0600); err != nil {
		t.Fatal(err)
	}
	zipPath := filepath.Join(outputDir, taskID+".zip")
	file, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	writer := zip.NewWriter(file)
	entry, err := writer.Create(`src/..\..\escape.js`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write([]byte("bad")); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	changed, err := migrateTaskArchive(ctx, repo, tempDir, outputDir, taskID)
	if err != nil || !changed {
		t.Fatalf("migration changed=%v err=%v", changed, err)
	}
	if entries := zipEntries(t, zipPath); len(entries) != 1 || entries[0] != "src/app.js" {
		t.Fatalf("unsafe archive was not replaced from source: %v", entries)
	}
}

func migrationTask(id string, status task.TaskStatus) *task.Task {
	now := time.Now()
	return &task.Task{
		ID:        id,
		Status:    status,
		CreatedAt: now,
		UpdatedAt: now,
		ArtifactSummary: &task.ArtifactSummary{
			FileCount:     1,
			DownloadReady: true,
			ArchiveSize:   1,
		},
		StageResults: []task.StageResult{{Stage: string(task.TaskPackaging)}},
	}
}

func zipEntries(t *testing.T, path string) []string {
	t.Helper()
	reader, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	entries := make([]string, 0, len(reader.File))
	for _, entry := range reader.File {
		entries = append(entries, entry.Name)
	}
	return entries
}
