package recover

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/keepbuild/seewxapkg/internal/infra/process"
)

func TestRunFallbackRecoverySuccess(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node unavailable")
	}
	root := t.TempDir()
	input := filepath.Join(root, "sample.wxapkg")
	if err := os.WriteFile(input, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	script := writeFallbackScript(t, `
const fs = require('fs');
const path = require('path');
const input = process.argv[2];
const output = input.replace(/\.wxapkg$/, '');
fs.mkdirSync(path.join(output, 'pages'), {recursive: true});
fs.writeFileSync(path.join(output, 'app.json'), '{"pages":[]}');
fs.writeFileSync(path.join(output, 'pages', 'a.js'), 'Page({})');
fs.writeFileSync(path.join(output, '.seewx-recovery-status'), '{"status":"completed","diagnostics":[]}');
`)
	result, err := RunFallbackRecovery(context.Background(), &process.NodeRunner{Binary: node, Timeout: 5 * time.Second}, script, input, filepath.Join(root, "work"))
	if err != nil {
		t.Fatal(err)
	}
	if !result.Success || result.Partial || result.Status != "completed" || len(result.Files) < 2 {
		t.Fatalf("unexpected fallback result: %#v", result)
	}
}

func TestRunFallbackRecoveryReportsExecutionAndEmptyOutput(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node unavailable")
	}
	for _, test := range []struct {
		name       string
		source     string
		wantCode   string
		wantStdErr string
	}{
		{name: "execution failure", source: `console.error("boom"); process.exit(2);`, wantCode: "recover.fallback.failed", wantStdErr: "boom"},
		{name: "empty output", source: `process.exit(0);`, wantCode: "recover.fallback.empty"},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			input := filepath.Join(root, "sample.wxapkg")
			if err := os.WriteFile(input, []byte("fixture"), 0600); err != nil {
				t.Fatal(err)
			}
			script := writeFallbackScript(t, test.source)
			result, err := RunFallbackRecovery(context.Background(), &process.NodeRunner{Binary: node, Timeout: 5 * time.Second}, script, input, filepath.Join(root, "work"))
			if err != nil {
				t.Fatal(err)
			}
			if result.Success || len(result.Diagnostics) == 0 || result.Diagnostics[0].Code != test.wantCode {
				t.Fatalf("unexpected fallback result: %#v", result)
			}
			if test.wantStdErr != "" && !strings.Contains(result.Diagnostics[0].Metadata["stderr"].(string), test.wantStdErr) {
				t.Fatalf("stderr not preserved: %#v", result.Diagnostics[0].Metadata)
			}
		})
	}
}

func writeFallbackScript(t *testing.T, source string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "fallback.js")
	if err := os.WriteFile(path, []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}
