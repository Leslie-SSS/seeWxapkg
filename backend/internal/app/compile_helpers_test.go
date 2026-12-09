package app

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/config"
	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/infra/storage"
	recovery "github.com/keepbuild/seewxapkg/internal/pipeline/recover"
	legacyservice "github.com/keepbuild/seewxapkg/internal/service"
)

func TestResetTaskForRetryClearsTransientStateOnly(t *testing.T) {
	now := time.Now()
	code, message, cause := "old", "old message", "old cause"
	current := &task.Task{
		ID:               "retry",
		Status:           task.TaskFailed,
		RequestedOptions: task.RequestedOptions{Beautify: true, Decompile: true},
		PackageProfile:   &pkg.PackageProfile{SuspectedVariant: "old"},
		StageResults:     []task.StageResult{{Stage: "old"}},
		ArtifactSummary:  &task.ArtifactSummary{FileCount: 1},
		RecoveryScore:    &task.RecoveryScore{Overall: 1},
		Diagnostics:      []pkg.Diagnostic{{Code: "old"}},
		ErrorCode:        &code,
		ErrorMessage:     &message,
		FailureCause:     &cause,
		Progress:         100,
		CurrentStage:     string(task.TaskFailed),
		CurrentMessage:   message,
		CreatedAt:        now.Add(-time.Hour),
		StageStartedAt:   map[string]time.Time{"old": now},
		StageAttempts:    map[string]int{"old": 1},
		CompletedAt:      &now,
	}
	resetTaskForRetry(current)
	if current.ID != "retry" || !current.RequestedOptions.Beautify || !current.CreatedAt.Equal(now.Add(-time.Hour)) {
		t.Fatal("retry reset changed stable task identity")
	}
	if current.Status != task.TaskQueued || current.Progress != 0 || current.CurrentStage != "queued" ||
		current.CompletedAt != nil || current.PackageProfile != nil || current.StageResults != nil ||
		current.ArtifactSummary != nil || current.RecoveryScore != nil || current.Diagnostics != nil ||
		current.ErrorCode != nil || current.ErrorMessage != nil || current.FailureCause != nil ||
		current.StageStartedAt != nil || current.StageAttempts != nil {
		t.Fatalf("retry reset retained transient state: %#v", current)
	}
}

func TestRemoveIfExistsHandlesBothOutcomes(t *testing.T) {
	_path := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(_path, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := removeIfExists(_path); err != nil {
		t.Fatal(err)
	}
	if err := removeIfExists(_path); err != nil {
		t.Fatalf("missing path must be ignored: %v", err)
	}
}

func TestHasExtFilesIsCaseInsensitive(t *testing.T) {
	root := t.TempDir()
	if hasExtFiles(root, ".wxml") {
		t.Fatal("empty tree reported extension")
	}
	if err := os.MkdirAll(filepath.Join(root, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "nested", "page.WXML"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if !hasExtFiles(root, ".wxml") || hasExtFiles(root, ".wxss") {
		t.Fatal("extension scan mismatch")
	}
}

func TestArtifactHelpersPreserveOrderAndSourcePriority(t *testing.T) {
	files := dedupeArtifactFiles([]task.ArtifactFile{
		{Path: "src/a.js", Source: "fallback"},
		{Path: "src/b.js", Source: "native"},
		{Path: "src/a.js", Source: "manifest"},
		{Path: "src/a.js", Source: "generated"},
	})
	want := []task.ArtifactFile{
		{Path: "src/a.js", Source: "manifest"},
		{Path: "src/b.js", Source: "native"},
	}
	if !reflect.DeepEqual(files, want) {
		t.Fatalf("artifact dedupe = %#v, want %#v", files, want)
	}
	counts := countArtifactSources(files)
	if counts["manifest"] != 1 || counts["native"] != 1 {
		t.Fatalf("artifact source counts = %#v", counts)
	}
	converted := toArtifactFiles([]recovery.RecoveredFile{{Path: "pages/a.js", Kind: "js", Source: "fallback"}})
	if len(converted) != 1 || converted[0].Path != "src/pages/a.js" {
		t.Fatalf("artifact conversion = %#v", converted)
	}
}

func TestDiagnosticsAndRecoveredSourceCounts(t *testing.T) {
	items := []pkg.Diagnostic{
		pkg.Info("a", "same", "s", "f"),
		pkg.Info("a", "same", "s", "f"),
		pkg.Warn("a", "same", "s", "f"),
	}
	deduped := dedupeDiagnostics(items)
	if len(deduped) != 2 || deduped[0].Severity != pkg.SeverityInfo || deduped[1].Severity != pkg.SeverityWarn {
		t.Fatalf("diagnostic dedupe = %#v", deduped)
	}
	counts := countRecoveredSources([]recovery.RecoveredFile{
		{Source: ""},
		{Source: "native"},
		{Source: "fallback"},
		{Source: "fallback"},
	})
	if counts["native"] != 2 || counts["fallback"] != 2 {
		t.Fatalf("recovered source counts = %#v", counts)
	}
	if chooseStageStatus(true, true) != "partial" || chooseStageStatus(true, false) != "success" || chooseStageStatus(false, false) != "failed" {
		t.Fatal("stage status precedence mismatch")
	}
}

func TestBuildAndRefreshArtifactSummaryKeepsLinksCountsAndReadiness(t *testing.T) {
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: t.TempDir()}, nil, nil, nil)
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "pages"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "pages", "a.js"), []byte("Page({})"), 0600); err != nil {
		t.Fatal(err)
	}
	current := &task.Task{ID: "summary", Status: task.TaskPackaging}
	dirs := storage.TaskDirs{SourceDir: source, ReportsDir: filepath.Join(source, "reports")}
	summary := service.buildArtifactSummary(current, dirs, "/private/report.json", "/private/diagnostics.json", nil)
	if summary.FileCount != 1 || summary.DownloadURL != "/api/download/summary" || summary.ReportURL != "/api/tasks/summary/report" || summary.DownloadReady {
		t.Fatalf("artifact summary = %#v", summary)
	}
	if summary.SourceBreakdown["native"] != 1 {
		t.Fatalf("source breakdown = %#v", summary.SourceBreakdown)
	}
	current.ArtifactSummary = summary
	zipPath := filepath.Join(service.cfg.OutputDir, current.ID+".zip")
	if err := os.WriteFile(zipPath, []byte("zip payload"), 0600); err != nil {
		t.Fatal(err)
	}
	service.refreshArtifactSummary(current)
	if !current.ArtifactSummary.DownloadReady || current.ArtifactSummary.ZipPath != zipPath || current.ArtifactSummary.ArchiveSize != int64(len("zip payload")) {
		t.Fatalf("archive metadata not refreshed: %#v", current.ArtifactSummary)
	}
	current.ArtifactSummary.SourceBreakdown = map[string]int{"old": 99}
	current.ArtifactSummary.Files = []task.ArtifactFile{{Path: "src/a.js", Source: "fallback"}, {Path: "src/b.js", Source: "native"}}
	service.refreshArtifactSummary(current)
	if !reflect.DeepEqual(current.ArtifactSummary.SourceBreakdown, map[string]int{"fallback": 1, "native": 1}) {
		t.Fatalf("refreshed source counts = %#v", current.ArtifactSummary.SourceBreakdown)
	}
}

func TestSaveDiagnosticSampleIsOptionalAndRequiresInput(t *testing.T) {
	current := &task.Task{ID: "diagnostic"}
	dirs := storage.TaskDirs{}
	service := NewCompileService(&config.Config{}, nil, nil, nil)
	if err := service.saveDiagnosticSample(current, dirs, []byte("input"), []byte("decoded"), "app"); err != nil {
		t.Fatalf("disabled sample collection failed: %v", err)
	}
	service.cfg.DiagnosticSamplesDir = t.TempDir()
	if err := service.saveDiagnosticSample(current, dirs, nil, nil, "app"); err != nil {
		t.Fatalf("empty sample must be ignored: %v", err)
	}
	if err := service.saveDiagnosticSample(current, dirs, []byte("original"), []byte("decoded"), "wx123"); err != nil {
		t.Fatal(err)
	}
	sampleDir := filepath.Join(service.cfg.DiagnosticSamplesDir, current.ID)
	data, err := os.ReadFile(filepath.Join(sampleDir, "input.wxapkg"))
	if err != nil || string(data) != "decoded" {
		t.Fatalf("sample bytes=%q err=%v", data, err)
	}
	secret, err := os.ReadFile(filepath.Join(sampleDir, "appid.txt"))
	if err != nil || string(secret) != "wx123" {
		t.Fatalf("sample secret=%q err=%v", secret, err)
	}
}

func TestReadinessValidatesStorageFormatterAndNode(t *testing.T) {
	valid := &config.Config{
		TempDir:              t.TempDir(),
		OutputDir:            t.TempDir(),
		TaskRepoDriver:       "memory",
		QueueDriver:          "inmem",
		NativeRecoverEnabled: true,
	}
	service := NewCompileService(valid, nil, nil, nil)
	capabilities, err := service.Readiness()
	if err != nil {
		t.Fatal(err)
	}
	if capabilities["repository"] != "memory" || capabilities["queue"] != "inmem" {
		t.Fatalf("capabilities = %#v", capabilities)
	}
	resources := capabilities["resources"].(map[string]bool)
	if len(resources) != 0 {
		t.Fatalf("unexpected resources = %#v", resources)
	}

	brokenTemp := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(brokenTemp, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	service.cfg.TempDir = brokenTemp
	if _, err := service.Readiness(); err == nil || !strings.Contains(err.Error(), "temp directory is not writable") {
		t.Fatalf("broken temp readiness error=%v", err)
	}
}

func TestReadinessRejectsUnavailableFormatterAndNode(t *testing.T) {
	legacyservice.StopBeautifyService()
	cfg := &config.Config{
		TempDir:         t.TempDir(),
		OutputDir:       t.TempDir(),
		BeautifyEnabled: true,
	}
	service := NewCompileService(cfg, nil, nil, nil)
	if _, err := service.Readiness(); err == nil || !strings.Contains(err.Error(), "formatter") {
		t.Fatalf("formatter readiness error=%v", err)
	}
	cfg.BeautifyEnabled = false
	cfg.FallbackRecoverEnabled = true
	cfg.NodeBinary = filepath.Join(t.TempDir(), "missing-node")
	if _, err := service.Readiness(); err == nil || !strings.Contains(err.Error(), "node.js runtime") {
		t.Fatalf("node readiness error=%v", err)
	}
}

func TestReadinessRejectsOutputAndMissingRecoveryResources(t *testing.T) {
	brokenOutput := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(brokenOutput, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	service := NewCompileService(&config.Config{TempDir: t.TempDir(), OutputDir: brokenOutput}, nil, nil, nil)
	if _, err := service.Readiness(); err == nil || !strings.Contains(err.Error(), "output directory is not writable") {
		t.Fatalf("broken output readiness error=%v", err)
	}

	t.Setenv("PATH", "")
	service = NewCompileService(&config.Config{
		TempDir:                t.TempDir(),
		OutputDir:              t.TempDir(),
		FallbackRecoverEnabled: true,
		NodeBinary:             "missing-node",
	}, nil, nil, nil)
	if _, err := service.Readiness(); err == nil || !strings.Contains(err.Error(), "node.js runtime") {
		t.Fatalf("missing node readiness error=%v", err)
	}
}

func TestReadinessFindsRecoveryResourcesFromWorkingDirectory(t *testing.T) {
	workingDir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", os.Getenv("PATH"))
	service := NewCompileService(&config.Config{
		TempDir:             t.TempDir(),
		OutputDir:           t.TempDir(),
		VerificationEnabled: true,
		NodeBinary:          "/usr/bin/true",
	}, nil, nil, nil)
	capabilities, err := service.Readiness()
	if err != nil {
		t.Fatalf("Readiness in %s: %v", workingDir, err)
	}
	resources := capabilities["resources"].(map[string]bool)
	if !resources["artifactVerifier"] {
		t.Fatalf("verifier resource not reported: %#v", resources)
	}
}
