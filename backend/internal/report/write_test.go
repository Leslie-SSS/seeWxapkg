package report

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func TestWriteRecoveryAndZipManifestPersistJSON(t *testing.T) {
	root := t.TempDir()
	recoveryPath := filepath.Join(root, "recovery-report.json")
	current := &task.Task{ID: "write", Status: task.TaskPartial}
	if err := WriteRecoveryReport(recoveryPath, BuildRecoveryReport(current)); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(recoveryPath)
	if err != nil || !json.Valid(data) {
		t.Fatalf("recovery report invalid: %q err=%v", data, err)
	}

	manifestPath := filepath.Join(root, "zip-manifest.json")
	manifest := &ZipManifest{TaskID: "write", Files: []string{"src/app.js"}}
	if err := WriteZipManifest(manifestPath, manifest); err != nil {
		t.Fatal(err)
	}
	data, err = os.ReadFile(manifestPath)
	var decoded ZipManifest
	if err != nil || json.Unmarshal(data, &decoded) != nil || decoded.TaskID != "write" || len(decoded.Files) != 1 {
		t.Fatalf("zip manifest invalid: %q err=%v", data, err)
	}
}

func TestReportWritersPropagateDirectoryErrors(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing", "report.json")
	if err := WriteRecoveryReport(missing, BuildRecoveryReport(&task.Task{ID: "missing"})); err == nil {
		t.Fatal("recovery writer accepted a missing directory")
	}
	if err := WriteZipManifest(missing, &ZipManifest{}); err == nil {
		t.Fatal("manifest writer accepted a missing directory")
	}
}
