package report

import (
	"encoding/json"
	"strings"
	"testing"
)

func FuzzSanitizeJSONBytesRemovesInternalPaths(f *testing.F) {
	for _, seed := range []string{
		"/Users/person/private/app.js",
		`C:\Users\person\private\app.js`,
		"/data/tasks/id/result/src/app.js",
		"/app/internal/report.json",
		"https://example.com/public",
		"https://example.com/data/",
		"pages/home/index.wxml",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, value string) {
		if len(value) > 4096 {
			t.Skip()
		}
		document := map[string]interface{}{
			"message": value,
			"nested": []interface{}{
				map[string]interface{}{"path": value},
				map[string]interface{}{"metadata": map[string]interface{}{"file": value}},
			},
		}
		data, err := json.Marshal(document)
		if err != nil {
			t.Fatal(err)
		}
		sanitized, err := SanitizeJSONBytes(data)
		if err != nil {
			t.Fatal(err)
		}
		text := string(sanitized)
		for _, leaked := range []string{"/Users/", `C:\Users`, "/data/", "/app/"} {
			if containsInternalPathOutsidePublicURL(text, leaked) {
				t.Fatalf("sanitized JSON leaked %q: %s", leaked, text)
			}
		}
	})
}

func containsInternalPathOutsidePublicURL(text, leak string) bool {
	scrubbed := publicURLOrInternalPath.ReplaceAllStringFunc(text, func(reference string) string {
		if isPublicNetworkURL(reference) {
			return ""
		}
		return reference
	})
	return strings.Contains(scrubbed, leak)
}
