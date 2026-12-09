package app

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/keepbuild/seewxapkg/internal/config"
	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
	"github.com/keepbuild/seewxapkg/internal/domain/task"
	"github.com/keepbuild/seewxapkg/internal/report"
)

type TaskQueryService struct {
	cfg  *config.Config
	repo task.Repository
}

func NewTaskQueryService(cfg *config.Config, repo task.Repository) *TaskQueryService {
	return &TaskQueryService{cfg: cfg, repo: repo}
}

func (s *TaskQueryService) GetTask(ctx context.Context, taskID string) (*task.Task, error) {
	return s.repo.Get(ctx, taskID)
}

func (s *TaskQueryService) GetReport(ctx context.Context, taskID string) (*report.RecoveryReport, error) {
	t, err := s.repo.Get(ctx, taskID)
	if err != nil {
		return nil, err
	}
	data, err := s.recoveryReportJSON(t)
	if err != nil {
		return nil, err
	}
	var result report.RecoveryReport
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (s *TaskQueryService) recoveryReportJSON(t *task.Task) ([]byte, error) {
	reportPath := s.resolveReportPath(t.ID, "recovery-report")
	var data []byte
	var err error
	if t.ArtifactSummary == nil || reportPath == "" {
		data, err = json.Marshal(report.BuildRecoveryReport(t))
	} else {
		data, err = os.ReadFile(reportPath)
	}
	if err != nil {
		return nil, err
	}
	data, err = report.SanitizeJSONBytes(data)
	if err != nil {
		return nil, err
	}
	if t.ErrorCode != nil && *t.ErrorCode == "input_cleanup_failed" {
		var snapshot map[string]json.RawMessage
		if err := json.Unmarshal(data, &snapshot); err != nil {
			return nil, err
		}
		if snapshot == nil {
			return nil, os.ErrInvalid
		}
		snapshot["status"], _ = json.Marshal(t.Status)
		snapshot["packaging"], _ = json.Marshal(report.PackagingSnapshot{Status: "unavailable"})
		if rawArtifacts, ok := snapshot["artifacts"]; ok {
			var artifacts map[string]json.RawMessage
			if err := json.Unmarshal(rawArtifacts, &artifacts); err != nil {
				return nil, err
			}
			if artifacts != nil {
				artifacts["downloadReady"] = json.RawMessage("false")
				snapshot["artifacts"], err = json.Marshal(artifacts)
				if err != nil {
					return nil, err
				}
			}
		}
		data, err = json.Marshal(snapshot)
	}
	return data, err
}

func (s *TaskQueryService) GetDiagnostics(ctx context.Context, taskID string) ([]pkg.Diagnostic, error) {
	t, err := s.repo.Get(ctx, taskID)
	if err != nil {
		return nil, err
	}
	return report.SanitizeDiagnostics(t.Diagnostics), nil
}

func (s *TaskQueryService) GetNamedReport(ctx context.Context, taskID string, name string) ([]byte, error) {
	t, err := s.repo.Get(ctx, taskID)
	if err != nil {
		return nil, err
	}
	reportPath := s.resolveReportPath(taskID, name)
	if t.ArtifactSummary == nil || reportPath == "" {
		return nil, os.ErrNotExist
	}
	if name == "recovery-report" {
		return s.recoveryReportJSON(t)
	}
	data, err := os.ReadFile(reportPath)
	if err != nil {
		return nil, err
	}
	return report.SanitizeJSONBytes(data)
}

func (s *TaskQueryService) ResolveZipPath(taskID string) string {
	if s.cfg == nil || s.cfg.OutputDir == "" || !safePathComponent(taskID) {
		return ""
	}
	return filepath.Join(s.cfg.OutputDir, taskID+".zip")
}

// ResolveReadyZipPath only exposes archives belonging to a persisted terminal
// task that explicitly declares its download ready. This prevents an orphaned
// ZIP from a failed finalization attempt from becoming publicly reachable.
func (s *TaskQueryService) ResolveReadyZipPath(ctx context.Context, taskID string) (string, error) {
	if !safePathComponent(taskID) {
		return "", os.ErrNotExist
	}
	current, err := s.repo.Get(ctx, taskID)
	if err != nil {
		return "", err
	}
	if current.ArtifactSummary == nil || !current.ArtifactSummary.DownloadReady || (current.Status != task.TaskCompleted && current.Status != task.TaskPartial) {
		return "", os.ErrNotExist
	}
	zipPath := s.ResolveZipPath(taskID)
	if zipPath == "" {
		return "", os.ErrNotExist
	}
	return zipPath, nil
}

func (s *TaskQueryService) resolveReportPath(taskID string, name string) string {
	if s.cfg == nil || s.cfg.TempDir == "" || !safePathComponent(taskID) {
		return ""
	}
	if name == "" {
		name = "recovery-report"
	}
	filename, ok := report.AllReports()[name]
	if !ok {
		return ""
	}
	return filepath.Join(s.cfg.TempDir, taskID, "result", "reports", filename)
}

func safePathComponent(value string) bool {
	return value != "" && value != "." && value != ".." && filepath.Base(value) == value && filepath.VolumeName(value) == ""
}
