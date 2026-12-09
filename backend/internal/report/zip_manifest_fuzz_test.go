package report

import (
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/infra/storage"
)

func FuzzBuildZipManifest(f *testing.F) {
	f.Add("src/app.js", "src/pages/index.wxml")
	f.Add("src/a:b", "src/a_b")
	f.Add("src/../../escape", "reports/private.json")
	f.Add("src/duplicate", "src/duplicate")
	f.Fuzz(func(t *testing.T, first, second string) {
		entries := []string{first, second}
		manifest, err := BuildZipManifest("task", entries, "src")
		valid := first != second
		for _, entry := range entries {
			valid = valid && storage.ValidateZipEntryPath(entry) == nil && strings.HasPrefix(entry, "src/")
		}
		if !valid {
			if err == nil {
				t.Fatalf("accepted invalid entries %#v", entries)
			}
			return
		}
		if err != nil {
			t.Fatalf("rejected valid entries %#v: %v", entries, err)
		}
		want := append([]string(nil), entries...)
		sort.Strings(want)
		if manifest.TaskID != "task" || !reflect.DeepEqual(manifest.Files, want) {
			t.Fatalf("manifest = %#v, want sorted entries %#v", manifest, want)
		}
	})
}
