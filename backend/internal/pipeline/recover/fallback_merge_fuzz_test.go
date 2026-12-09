package recover

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func FuzzFallbackMergeMatchesPrecedenceModel(f *testing.F) {
	f.Add("pages/home/index.js", []byte("native"), []byte("fallback"), uint8(0))
	f.Add("components/card/index.wxml", []byte("same"), []byte("same"), uint8(1))
	f.Add("pages/detail/data.json", []byte("native"), []byte("native"), uint8(2))
	f.Fuzz(func(t *testing.T, relative string, native, fallback []byte, mode uint8) {
		if len(relative) == 0 || len(relative) > 256 || len(native) > 4096 || len(fallback) > 4096 {
			t.Skip()
		}
		if !isSafeMergeFixturePath(relative) {
			t.Skip()
		}
		relative = filepath.FromSlash(relative)
		base := t.TempDir()
		target := filepath.Join(base, "target")
		fallbackDir := filepath.Join(base, "fallback")
		if err := os.MkdirAll(target, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(filepath.Join(target, relative)), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(filepath.Join(fallbackDir, relative)), 0700); err != nil {
			t.Fatal(err)
		}
		hasNative := mode%3 != 0
		if hasNative {
			if err := os.WriteFile(filepath.Join(target, relative), native, 0600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(fallbackDir, relative), fallback, 0600); err != nil {
			t.Fatal(err)
		}
		result, err := MergeFallbackArtifactsWithPolicy(target, fallbackDir)
		if err != nil {
			t.Fatal(err)
		}
		got, err := os.ReadFile(filepath.Join(target, relative))
		if err != nil {
			t.Fatal(err)
		}
		switch {
		case !hasNative:
			if !bytes.Equal(got, fallback) || result.Added != 1 || result.Preserved != 0 || result.Identical != 0 {
				t.Fatalf("missing target precedence mismatch: data=%q result=%#v", got, result)
			}
		case bytes.Equal(native, fallback):
			if !bytes.Equal(got, native) || result.Identical != 1 || result.Added != 0 || result.Preserved != 0 {
				t.Fatalf("identical precedence mismatch: data=%q result=%#v", got, result)
			}
		default:
			if !bytes.Equal(got, native) || result.Preserved != 1 || result.Added != 0 || result.Identical != 0 {
				t.Fatalf("native precedence mismatch: data=%q result=%#v", got, result)
			}
		}
	})
}

func isSafeMergeFixturePath(value string) bool {
	if !utf8.ValidString(value) || strings.ContainsAny(value, "\\:\x00") || filepath.IsAbs(value) {
		return false
	}
	cleaned := filepath.Clean(filepath.FromSlash(value))
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".."+string(filepath.Separator)) {
		return false
	}
	switch strings.ToLower(filepath.Ext(cleaned)) {
	case ".js", ".json", ".wxml", ".wxss", ".wxs":
		return true
	default:
		return false
	}
}
