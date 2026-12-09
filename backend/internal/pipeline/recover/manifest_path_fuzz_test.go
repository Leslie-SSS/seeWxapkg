package recover

import (
	"os"
	"path/filepath"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func FuzzRecoveredPageConfigsStayInsideSourceRoot(f *testing.F) {
	for _, seed := range []string{
		"pages/home/index.json",
		"../escape.json",
		`..\escape.json`,
		`C:\escape.json`,
		"/absolute.json",
		"pages/../../escape.json",
		"pages/./home/index.json",
		"\xff:/escape.json",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, jsonPath string) {
		if len(jsonPath) > 1024 {
			t.Skip()
		}
		base := t.TempDir()
		sourceDir := filepath.Join(base, "source")
		reportsDir := filepath.Join(base, "reports")
		outsideDir := filepath.Join(base, "outside")
		for _, directory := range []string{sourceDir, reportsDir, outsideDir} {
			if err := os.MkdirAll(directory, 0700); err != nil {
				t.Fatal(err)
			}
		}
		sentinel := filepath.Join(outsideDir, "sentinel")
		if err := os.WriteFile(sentinel, []byte("unchanged"), 0600); err != nil {
			t.Fatal(err)
		}
		normalized := &pkg.NormalizedPackage{
			Manifest: pkg.ManifestIR{Pages: []string{"pages/home/index"}},
			Pages: []pkg.PageIR{{
				Path:     "pages/home/index",
				JSONPath: jsonPath,
				Config:   map[string]interface{}{"value": jsonPath},
			}},
		}
		if _, err := RecoverManifest(normalized, sourceDir, reportsDir); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(sentinel)
		if err != nil || string(data) != "unchanged" {
			t.Fatalf("outside sentinel changed: data=%q err=%v", data, err)
		}
		entries, err := os.ReadDir(base)
		if err != nil {
			t.Fatal(err)
		}
		allowed := map[string]bool{"source": true, "reports": true, "outside": true}
		for _, entry := range entries {
			if !allowed[entry.Name()] {
				t.Fatalf("manifest path %q escaped source root: %s", jsonPath, entry.Name())
			}
		}
	})
}
