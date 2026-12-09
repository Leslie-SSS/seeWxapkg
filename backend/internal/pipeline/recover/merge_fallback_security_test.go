package recover

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestMergeFallbackArtifactsRejectsTargetSymlinkParents(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	root := t.TempDir()
	target := filepath.Join(root, "target")
	fallback := filepath.Join(root, "fallback")
	outside := filepath.Join(root, "outside")
	for _, dir := range []string{target, fallback, outside} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(target, "pages")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	writeFallbackTestFile(t, fallback, "pages/new.js", "Page({})")
	testMergeFallbackTargetSymlinkRejected(t, target, fallback, outside)
}

func TestMergeFallbackArtifactsRejectsNestedTargetSymlinkParents(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	root := t.TempDir()
	target := filepath.Join(root, "target")
	fallback := filepath.Join(root, "fallback")
	outside := filepath.Join(root, "outside")
	for _, dir := range []string{target, fallback, outside, filepath.Join(target, "pages")} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(target, "pages", "home")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	writeFallbackTestFile(t, fallback, "pages/home/new.js", "Page({})")
	testMergeFallbackTargetSymlinkRejected(t, target, fallback, outside)
}

func TestMergeFallbackArtifactsRejectsSymlinkTargetRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink permissions differ on Windows")
	}
	root := t.TempDir()
	realTarget := filepath.Join(root, "real-target")
	target := filepath.Join(root, "target-link")
	fallback := filepath.Join(root, "fallback")
	for _, dir := range []string{realTarget, fallback} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(realTarget, target); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	writeFallbackTestFile(t, fallback, "pages/new.js", "Page({})")
	if _, err := MergeFallbackArtifactsWithPolicy(target, fallback); err == nil {
		t.Fatal("expected merge to reject symlink target root")
	}
	if _, err := os.Stat(filepath.Join(realTarget, "pages", "new.js")); !os.IsNotExist(err) {
		t.Fatalf("fallback wrote through target-root symlink: %v", err)
	}
}

func TestMergeFallbackArtifactsNeverOverwritesExistingTarget(t *testing.T) {
	target := t.TempDir()
	fallback := t.TempDir()
	writeFallbackTestFile(t, target, "pages/home/index.js", "native")
	writeFallbackTestFile(t, fallback, "pages/home/index.js", "fallback")

	result, err := MergeFallbackArtifactsWithPolicy(target, fallback)
	if err != nil {
		t.Fatal(err)
	}
	if result.Preserved != 1 || result.Added != 0 {
		t.Fatalf("merge result = %#v, want preserve only", result)
	}
	content, err := os.ReadFile(filepath.Join(target, "pages/home/index.js"))
	if err != nil || string(content) != "native" {
		t.Fatalf("existing target changed: content=%q err=%v", content, err)
	}
}

func testMergeFallbackTargetSymlinkRejected(t *testing.T, target, fallback, outside string) {
	t.Helper()

	if _, err := MergeFallbackArtifactsWithPolicy(target, fallback); err == nil {
		t.Fatal("expected merge to reject target symlink parent")
	}
	if err := filepath.Walk(outside, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if !info.IsDir() {
			t.Errorf("fallback wrote outside target tree: %s", path)
		}
		return nil
	}); err != nil {
		t.Fatalf("fallback wrote through target symlink: %v", err)
	}
}
