package process

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestResolveExistingPathSearchesParentDirectories(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "internal", "beautify", "runtime", "verify_artifacts.js")
	if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(target, []byte("console.log('ok')"), 0644); err != nil {
		t.Fatalf("write file: %v", err)
	}

	nested := filepath.Join(root, "tests", "integration")
	if err := os.MkdirAll(nested, 0755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}

	originalWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	defer func() { _ = os.Chdir(originalWD) }()
	if err := os.Chdir(nested); err != nil {
		t.Fatalf("chdir: %v", err)
	}

	resolved, err := ResolveExistingPath(filepath.Join("internal", "beautify", "runtime", "verify_artifacts.js"))
	if err != nil {
		t.Fatalf("ResolveExistingPath returned error: %v", err)
	}
	targetInfo, err := os.Stat(target)
	if err != nil {
		t.Fatalf("stat target: %v", err)
	}
	resolvedInfo, err := os.Stat(resolved)
	if err != nil {
		t.Fatalf("stat resolved path: %v", err)
	}
	if !os.SameFile(targetInfo, resolvedInfo) {
		t.Fatalf("expected %s and %s to resolve to the same file", target, resolved)
	}
}

func TestBoundedTailBufferRetainsOnlyDiagnosticTail(t *testing.T) {
	buffer := newBoundedTailBuffer(8)
	if n, err := buffer.Write([]byte("012345")); err != nil || n != 6 {
		t.Fatalf("first write: n=%d err=%v", n, err)
	}
	if n, err := buffer.Write([]byte("6789abcdef")); err != nil || n != 10 {
		t.Fatalf("second write: n=%d err=%v", n, err)
	}
	if buffer.TotalBytes() != 16 {
		t.Fatalf("expected 16 total bytes, got %d", buffer.TotalBytes())
	}
	got := buffer.String()
	if !strings.Contains(got, "output truncated") || !strings.HasSuffix(got, "89abcdef") {
		t.Fatalf("unexpected bounded output: %q", got)
	}
}

func TestBoundedTailBufferHandlesSingleOversizedWrite(t *testing.T) {
	buffer := newBoundedTailBuffer(4)
	_, _ = buffer.Write([]byte("abcdefgh"))
	if got := buffer.String(); !strings.HasSuffix(got, "efgh") {
		t.Fatalf("expected final four bytes, got %q", got)
	}
}

func TestRunInDirCapturesOutputWorkingDirectoryAndFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture is Unix-only")
	}
	shell, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh unavailable")
	}
	workDir := t.TempDir()
	script := filepath.Join(t.TempDir(), "probe.sh")
	if err := os.WriteFile(script, []byte(`pwd; echo err >&2; exit 0`), 0700); err != nil {
		t.Fatal(err)
	}
	runner := &NodeRunner{Binary: shell, Timeout: time.Second, OutputLimitBytes: 128}
	stdout, stderr, err := runner.RunInDir(context.Background(), workDir, script)
	if err != nil {
		t.Fatal(err)
	}
	wantDir, err := filepath.EvalSymlinks(workDir)
	if err != nil {
		t.Fatal(err)
	}
	gotDir, err := filepath.EvalSymlinks(strings.TrimSpace(stdout))
	if err != nil || gotDir != wantDir {
		t.Fatalf("cwd=%q want=%q err=%v", stdout, wantDir, err)
	}
	if !strings.Contains(stderr, "err") {
		t.Fatalf("stderr=%q", stderr)
	}

	if err := os.WriteFile(script, []byte(`echo stdout-failure; exit 7`), 0700); err != nil {
		t.Fatal(err)
	}
	stdout, stderr, err = runner.RunInDir(context.Background(), workDir, script)
	if err == nil || !strings.Contains(stdout, "stdout-failure") || !strings.Contains(stderr, "stdout-failure") {
		t.Fatalf("failure capture stdout=%q stderr=%q err=%v", stdout, stderr, err)
	}
}

func TestRunInDirTimesOutAndTruncatesTail(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell fixture is Unix-only")
	}
	shell, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh unavailable")
	}
	script := filepath.Join(t.TempDir(), "probe.sh")
	if err := os.WriteFile(script, []byte(`sleep 0.2; echo late`), 0700); err != nil {
		t.Fatal(err)
	}
	_, _, err = (&NodeRunner{Binary: shell, Timeout: 20 * time.Millisecond}).RunInDir(context.Background(), t.TempDir(), script)
	if err == nil {
		t.Fatal("timed-out process returned nil error")
	}

	if err := os.WriteFile(script, []byte(`printf 0123456789`), 0700); err != nil {
		t.Fatal(err)
	}
	stdout, _, err := (&NodeRunner{Binary: shell, Timeout: time.Second, OutputLimitBytes: 4}).Run(context.Background(), script)
	if err != nil || !strings.Contains(stdout, "output truncated") || !strings.HasSuffix(stdout, "6789") {
		t.Fatalf("bounded output=%q err=%v", stdout, err)
	}
}
