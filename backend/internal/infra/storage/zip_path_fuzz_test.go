package storage

import (
	"path"
	"strings"
	"testing"
)

func FuzzValidateZipEntryPath(f *testing.F) {
	for _, seed := range []string{"src/app.js", "src/../../escape.js", `src\..\escape.js`, "src/a:b", "/absolute", "src//app.js", "src/./app.js", "src/../app.js", "src/页面.wxml", "", "\xff"} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, value string) {
		if ValidateZipEntryPath(value) != nil {
			return
		}
		if value == "" || strings.ContainsAny(value, "\\\x00:") || strings.HasPrefix(value, "/") {
			t.Fatalf("accepted platform-unsafe ZIP path %q", value)
		}
		if clean := path.Clean(value); clean != value || clean == "." || clean == ".." || strings.HasPrefix(clean, "../") {
			t.Fatalf("accepted non-canonical or escaping ZIP path %q (clean %q)", value, clean)
		}
	})
}
