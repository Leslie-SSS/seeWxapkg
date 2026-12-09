package normalize

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestCollectRawArtifactsDoesNotLoadBinaryAssets(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "app.json"), []byte(`{"pages":["pages/home/index"]}`), 0644); err != nil {
		t.Fatal(err)
	}
	asset := []byte("binary-looking-prefix-without-a-nul")
	if err := os.WriteFile(filepath.Join(root, "large-image.png"), asset, 0644); err != nil {
		t.Fatal(err)
	}

	raw, err := collectRawArtifacts(root)
	if err != nil {
		t.Fatal(err)
	}
	if _, loaded := raw.FileContents["large-image.png"]; loaded {
		t.Fatal("binary asset must not be loaded into FileContents")
	}
	if _, loaded := raw.FileContents["app.json"]; !loaded {
		t.Fatal("text artifact should be loaded")
	}
}

func TestParseJSONFileContentMatchesJSONUnmarshal(t *testing.T) {
	cases := [][]byte{
		[]byte(`{"pages":["pages/home"],"window":{"title":"home"}}`),
		[]byte(`{}`),
		[]byte(`{"value":null,"number":1.25}`),
		[]byte(`{"trailing":true} {}`),
		[]byte(`[]`),
	}
	for _, input := range cases {
		want := make(map[string]interface{})
		wantErr := json.Unmarshal(input, &want)
		got, gotErr := parseJSONFileContent(input)
		if (gotErr != nil) != (wantErr != nil) {
			t.Fatalf("input %q: parse error = %v, want %v", input, gotErr, wantErr)
		}
		if gotErr == nil && !reflect.DeepEqual(got, want) {
			t.Fatalf("input %q: parsed = %#v, want %#v", input, got, want)
		}
	}
}
