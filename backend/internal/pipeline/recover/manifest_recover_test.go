package recover

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func TestRecoverManifestWritesOnlyIRBackedAppJSON(t *testing.T) {
	sourceDir := t.TempDir()
	reportsDir := t.TempDir()
	normalized := &pkg.NormalizedPackage{
		Manifest: pkg.ManifestIR{
			Pages:    []string{"pages/home/index"},
			Window:   map[string]interface{}{"navigationBarTitleText": "Recovered"},
			Original: map[string]interface{}{"pages": []string{"stale"}, "futureOption": map[string]interface{}{"enabled": true}},
			Sources:  map[string]string{"pages": "app-config.json", "window": "app-config.json"},
		},
		Pages: []pkg.PageIR{{Path: "pages/home/index"}},
	}

	result, err := RecoverManifest(normalized, sourceDir, reportsDir)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Success || result.Sources["pages"] != "app-config.json" {
		t.Fatalf("unexpected recovery result: %#v", result)
	}
	data, err := os.ReadFile(filepath.Join(sourceDir, "app.json"))
	if err != nil {
		t.Fatal(err)
	}
	var appJSON map[string]interface{}
	if err := json.Unmarshal(data, &appJSON); err != nil {
		t.Fatal(err)
	}
	pages, ok := appJSON["pages"].([]interface{})
	if !ok || len(pages) != 1 || pages[0] != "pages/home/index" {
		t.Fatalf("app.json pages were not taken from ManifestIR: %#v", appJSON["pages"])
	}
	window, ok := appJSON["window"].(map[string]interface{})
	if !ok || window["navigationBarTitleText"] != "Recovered" {
		t.Fatalf("app.json window was not taken from ManifestIR: %#v", appJSON["window"])
	}
	future, ok := appJSON["futureOption"].(map[string]interface{})
	if !ok || future["enabled"] != true {
		t.Fatalf("unknown original app.json fields were not preserved: %#v", appJSON["futureOption"])
	}
}

func TestRecoveredPageConfigsRejectNonPOSIXPaths(t *testing.T) {
	sourceDir := t.TempDir()
	unsafePaths := []string{"../escape.json", `..\escape.json`, `C:\escape.json`, "/absolute.json"}
	pages := make([]pkg.PageIR, 0, len(unsafePaths))
	for index, unsafe := range unsafePaths {
		pages = append(pages, pkg.PageIR{
			Path:     "pages/safe" + string(rune('a'+index)),
			JSONPath: unsafe,
			Config:   map[string]interface{}{"unsafe": unsafe},
		})
	}
	normalized := &pkg.NormalizedPackage{
		Manifest: pkg.ManifestIR{Pages: []string{"pages/safea"}},
		Pages:    pages,
	}
	if _, err := RecoverManifest(normalized, sourceDir, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	entries := 0
	err := filepath.WalkDir(sourceDir, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		entries++
		if filepath.Base(path) != "app.json" {
			t.Fatalf("unsafe page config was written: %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if entries != 1 {
		t.Fatalf("wrote %d source files, want only app.json", entries)
	}
}

func TestRecoverManifestWritesInferredSubPackagePages(t *testing.T) {
	sourceDir := t.TempDir()
	normalized := &pkg.NormalizedPackage{
		Manifest: pkg.ManifestIR{
			Pages: []string{"pages/home/index", "packageA/pages/detail/index"},
			SubPackages: []pkg.SubPackageIR{
				{Root: "packageA/pages/", Pages: []string{"detail/index"}},
			},
			Original: map[string]interface{}{
				"pages": []interface{}{"pages/home/index", "packageA/pages/detail/index"},
				"subPackages": []interface{}{
					map[string]interface{}{"root": "packageA/pages/", "independent": true},
				},
			},
			Sources:    map[string]string{"pages": "app.json", "subPackages": "app.json"},
			Confidence: map[string]string{"subPackages": "inferred"},
		},
		Pages: []pkg.PageIR{{Path: "pages/home/index"}, {Path: "packageA/pages/detail/index"}},
	}
	if _, err := RecoverManifest(normalized, sourceDir, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(sourceDir, "app.json"))
	if err != nil {
		t.Fatal(err)
	}
	var appJSON map[string]interface{}
	if err := json.Unmarshal(data, &appJSON); err != nil {
		t.Fatal(err)
	}
	subPackages, ok := appJSON["subPackages"].([]interface{})
	if !ok || len(subPackages) != 1 {
		t.Fatalf("subPackages = %#v", appJSON["subPackages"])
	}
	entry := subPackages[0].(map[string]interface{})
	pages, ok := entry["pages"].([]interface{})
	if !ok || len(pages) != 1 || pages[0] != "detail/index" {
		t.Fatalf("inferred subpackage pages = %#v", entry["pages"])
	}
	mainPages, ok := appJSON["pages"].([]interface{})
	if !ok || len(mainPages) != 1 || mainPages[0] != "pages/home/index" {
		t.Fatalf("main pages should exclude subpackage page: %#v", appJSON["pages"])
	}
	if entry["independent"] != true {
		t.Fatalf("subpackage unknown field lost: %#v", entry)
	}
}

func TestRecoverManifestKeepsPagesOfUnresolvedSubPackagesInMain(t *testing.T) {
	sourceDir := t.TempDir()
	normalized := &pkg.NormalizedPackage{
		Manifest: pkg.ManifestIR{
			Pages:       []string{"missing/page/index"},
			SubPackages: []pkg.SubPackageIR{{Root: "missing/"}},
			Original: map[string]interface{}{
				"pages": []interface{}{"missing/page/index"},
				"subPackages": []interface{}{
					map[string]interface{}{"root": "missing/"},
				},
			},
			Sources: map[string]string{"pages": "app.json", "subPackages": "app.json"},
		},
		Pages: []pkg.PageIR{{Path: "missing/page/index"}},
	}
	if _, err := RecoverManifest(normalized, sourceDir, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(sourceDir, "app.json"))
	if err != nil {
		t.Fatal(err)
	}
	var appJSON map[string]interface{}
	if err := json.Unmarshal(data, &appJSON); err != nil {
		t.Fatal(err)
	}
	pages, ok := appJSON["pages"].([]interface{})
	if !ok || len(pages) != 1 || pages[0] != "missing/page/index" {
		t.Fatalf("unresolved subpackage page must stay in main pages: %#v", appJSON["pages"])
	}
}
