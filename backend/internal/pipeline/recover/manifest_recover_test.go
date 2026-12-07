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
