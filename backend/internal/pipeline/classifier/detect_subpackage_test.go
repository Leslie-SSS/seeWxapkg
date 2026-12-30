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
	markers := []string{"mysubpackages/pkg/index.js", "foo/subpackages-old/index.js", "subpackagesx/a.js", "pages/subpackages/index.js", "nested/subpackages/pkg/index.html", "nested/__APP__backup/index.js", "foo/__APP__x/a.js"}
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

func TestRootSubpackagesWithMainRuntimeStayFullPackage(t *testing.T) {
	cases := []struct {
		name        string
		markers     []string
		wantVariant string
		wantGame    bool
	}{
		{
			name:        "app-service",
			markers:     []string{"subpackages/pkg/index.js", "app-service.js", "app-config.json"},
			wantVariant: "wechat4x",
		},
		{
			name:        "game",
			markers:     []string{"subpackages/pkg/index.js", "game.js", "game.json"},
			wantVariant: "game",
			wantGame:    true,
		},
		{
			name:        "native-renderer-only",
			markers:     []string{"subpackages/pkg/index.js", "app-config.json", "page-frame.html"},
			wantVariant: "wechat4x",
		},
		{
			name:        "game-config",
			markers:     []string{"subpackages/pkg/index.js", "game.json"},
			wantVariant: "game",
			wantGame:    true,
		},
	}
	data := []byte{0xBE, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xED}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			for _, marker := range tc.markers {
				path := filepath.Join(dir, filepath.FromSlash(marker))
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			profile, err := DetectPackageProfile(data, dir)
			if err != nil {
				t.Fatal(err)
			}
			if profile.IsSubPackage || profile.SuspectedVariant != tc.wantVariant || profile.IsGamePackage != tc.wantGame {
				t.Fatalf("profile = %#v, want full package variant %q", profile, tc.wantVariant)
			}
		})
	}
}
