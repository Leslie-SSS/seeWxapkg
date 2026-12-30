package classifier

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDetectSubpackageLayouts(t *testing.T) {
	markers := []string{
		"subpackages/pkg/pages/index.js",
		"subpackages/page.js",
		"__APP__/pkg/index.js",
		"nested/__APP__/pkg/index.js",
	}
	data := []byte{0xBE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xED}
	for _, marker := range markers {
		t.Run(marker, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, filepath.FromSlash(marker))
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
				t.Fatal(err)
			}
			profile, err := DetectPackageProfile(data, dir)
			if err != nil {
				t.Fatal(err)
			}
			if !profile.IsSubPackage || profile.SuspectedVariant != "subpackage" || profile.SupportsFallbackRecovery() {
				t.Fatalf("profile = %#v, want standalone subpackage without main runtime", profile)
			}
		})
	}
}

func TestDetectSubpackageNameRequiresPathSegment(t *testing.T) {
	markers := []string{"mysubpackages/pkg/index.js", "foo/subpackages-old/index.js", "subpackagesx/a.js", "pages/subpackages/index.js", "nested/subpackages/pkg/index.html"}
	data := []byte{0xBE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xED}
	for _, marker := range markers {
		t.Run(marker, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, filepath.FromSlash(marker))
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
				t.Fatal(err)
			}
			profile, err := DetectPackageProfile(data, dir)
			if err != nil {
				t.Fatal(err)
			}
			if profile.IsSubPackage {
				t.Fatalf("profile = %#v, unrelated path must not be a subpackage", profile)
			}
		})
	}
}
