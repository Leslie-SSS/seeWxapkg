package normalize

import (
	"encoding/json"
	"testing"
)

func FuzzNormalizeManifestAcceptedJSONIsDeduplicated(f *testing.F) {
	for _, seed := range []string{
		`{"pages":["pages/a","pages/a",""]}`,
		`{"pages":"not-a-list"}`,
		`{"subPackages":[{"root":"pkg","pages":["a","a"]}]}`,
		`{"window":{"navigationBarTitleText":"x"},"pages":["pages/b"]}`,
		`[]`,
		`null`,
	} {
		f.Add([]byte(seed))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 64*1024 {
			t.Skip()
		}
		var appJSON map[string]interface{}
		if err := json.Unmarshal(data, &appJSON); err != nil {
			t.Skip()
		}
		raw := &RawArtifactSet{
			RootDir:      "/pkg",
			AppJSON:      appJSON,
			PageJSON:     map[string]map[string]interface{}{},
			Files:        []string{"pages/a/index.wxml", "pages/a/index.js", "pages/a/index.wxml"},
			FileContents: map[string]string{},
		}
		manifest, _, err := NormalizeManifest(raw)
		if err != nil {
			t.Fatal(err)
		}
		seen := make(map[string]struct{}, len(manifest.Pages))
		for _, page := range manifest.Pages {
			if page == "" {
				t.Fatalf("empty manifest page from %s", data)
			}
			if _, exists := seen[page]; exists {
				t.Fatalf("duplicate manifest page %q from %s", page, data)
			}
			seen[page] = struct{}{}
		}
	})
}
