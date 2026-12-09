package storage

import (
	"path/filepath"
	"strings"
	"testing"
)

func FuzzSafePackageOutputPath(f *testing.F) {
	for _, seed := range []string{"app.js", "pages/index.wxml", "/package-root.js", "../escape.js", `..\escape.js`, "C:/escape", "foo/bar:baz", "a//b", "./a.js", "", "\x00app.js", "\xff"} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, name string) {
		root := t.TempDir()
		target, err := SafePackageOutputPath(root, name)
		if err != nil {
			return
		}
		absRoot, err := filepath.Abs(root)
		if err != nil {
			t.Fatal(err)
		}
		rel, err := filepath.Rel(absRoot, target)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			t.Fatalf("path %q resolved outside root: target=%q rel=%q", name, target, rel)
		}
	})
}
