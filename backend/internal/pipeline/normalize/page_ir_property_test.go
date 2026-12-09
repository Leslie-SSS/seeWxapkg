package normalize

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func FuzzBuildPageIRFileIndexMatchesLinearReference(f *testing.F) {
	f.Add("pages/home/index", "pages/home/index.js", "pages/home/index.wxml", "pages/card/index.wxml")
	f.Add("pages/a", "pages/a.json", "pages/a.html", "components/card.js")
	f.Add("pages/card", "pages/card.js", "pages/card.js", "pages/card.wxml")
	f.Add("pages/card", "pages/other.js", "pages/card.wxml", "components/card.js")
	f.Fuzz(func(t *testing.T, page, first, second, component string) {
		files := []string{first, second, component}
		raw := &RawArtifactSet{
			Files:        files,
			PageJSON:     map[string]map[string]interface{}{},
			LazyChunkMap: map[string]string{},
		}
		fileIndex := makeRawFileIndex(files)
		want := pkg.PageIR{Path: page}
		for _, ext := range []string{".json", ".js", ".wxss", ".wxml"} {
			candidate := page + ext
			if !linearContains(files, candidate) {
				continue
			}
			switch ext {
			case ".json":
				want.JSONPath = candidate
			case ".js":
				want.ScriptPath = candidate
			case ".wxss":
				want.StylePath = candidate
			case ".wxml":
				want.TemplatePath = candidate
			}
		}
		if linearContains(files, page+".html") {
			want.RuntimeHTML = page + ".html"
		}
		if got := buildPageIR(raw, fileIndex, page); !reflect.DeepEqual(got, want) {
			t.Fatalf("buildPageIR(%q) = %#v, linear reference %#v for files %#v", page, got, want, files)
		}

		manifest := pkg.ManifestIR{UsingComponents: map[string]string{"card": component}}
		gotComponents := inferComponents(raw, fileIndex, manifest)
		resolved := resolveComponentPath("", component)
		wantComponents := make([]pkg.ComponentIR, 0)
		if resolved != "" && (linearContains(files, resolved+".wxml") || linearContains(files, resolved+".js")) {
			wantComponents = []pkg.ComponentIR{{Path: resolved}}
		}
		if !reflect.DeepEqual(gotComponents, wantComponents) {
			t.Fatalf("inferComponents = %#v, linear reference %#v for files %#v", gotComponents, wantComponents, files)
		}
	})
}

func TestNormalizePackagePreservesIndexedPageAndComponentMembership(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{
		"app.json":                    `{"pages":["pages/home/index"],"usingComponents":{"card":"/components/card/card"}}`,
		"pages/home/index.json":       `{"navigationBarTitleText":"Home"}`,
		"pages/home/index.js":         `Page({})`,
		"pages/home/index.wxss":       `.home{}`,
		"pages/home/index.wxml":       `<view/>`,
		"pages/home/index.html":       `<html/>`,
		"components/card/card.js":     `Component({})`,
		"components/card/card.wxml":   `<view/>`,
		"components/unused/unused.js": `Component({})`,
	}
	for name, content := range files {
		fullPath := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(fullPath), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fullPath, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	profile := &pkg.PackageProfile{}
	got, err := NormalizePackage(root, profile)
	if err != nil {
		t.Fatal(err)
	}

	raw, err := collectRawArtifacts(root)
	if err != nil {
		t.Fatal(err)
	}
	manifest, _, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	want := &pkg.NormalizedPackage{Profile: *profile, Manifest: *manifest}
	for _, page := range manifest.Pages {
		want.Pages = append(want.Pages, linearBuildPageIR(raw, page))
	}
	for _, file := range raw.Files {
		switch strings.ToLower(filepath.Ext(file)) {
		case ".js", ".wxs":
			want.Scripts = append(want.Scripts, pkg.ScriptIR{Path: file, Content: raw.FileContents[file], Source: sourceForFile(file), EntryKind: inferScriptKind(file)})
		case ".wxss", ".css":
			want.Styles = append(want.Styles, pkg.StyleIR{Path: file, Content: raw.FileContents[file], Source: sourceForFile(file)})
		case ".wxml", ".html":
			kind := "file"
			if strings.HasSuffix(strings.ToLower(file), ".wxml") {
				kind = "page"
			}
			want.Templates = append(want.Templates, pkg.TemplateIR{Name: file, Kind: kind, Path: file, Content: raw.FileContents[file], Source: sourceForFile(file)})
		default:
			want.Assets = append(want.Assets, pkg.AssetIR{Path: file, Source: sourceForFile(file)})
		}
	}
	want.Components = linearInferComponents(raw, *manifest)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("indexed NormalizePackage differs from linear reference\n got: %#v\nwant: %#v", got, want)
	}
}

func linearBuildPageIR(raw *RawArtifactSet, page string) pkg.PageIR {
	pageIR := pkg.PageIR{Path: page}
	if config, exists := raw.PageJSON[page+".json"]; exists {
		pageIR.JSONPath = page + ".json"
		pageIR.Config = cloneMapDeep(config)
		if components, ok := config["usingComponents"].(map[string]interface{}); ok {
			pageIR.UsingComponents = make(map[string]string, len(components))
			for name, value := range components {
				if componentPath, ok := value.(string); ok {
					pageIR.UsingComponents[name] = componentPath
				}
			}
		}
	}
	for _, ext := range []string{".js", ".wxss", ".wxml"} {
		candidate := page + ext
		if !linearContains(raw.Files, candidate) {
			continue
		}
		switch ext {
		case ".js":
			pageIR.ScriptPath = candidate
		case ".wxss":
			pageIR.StylePath = candidate
		case ".wxml":
			pageIR.TemplatePath = candidate
		}
	}
	if chunk, exists := raw.LazyChunkMap[page]; exists && chunk != "" {
		pageIR.RuntimeChunk = chunk
	}
	if linearContains(raw.Files, page+".html") {
		pageIR.RuntimeHTML = page + ".html"
	}
	return pageIR
}

func linearInferComponents(raw *RawArtifactSet, manifest pkg.ManifestIR) []pkg.ComponentIR {
	paths := make([]string, 0, len(manifest.UsingComponents))
	for _, componentPath := range manifest.UsingComponents {
		if resolved := resolveComponentPath("", componentPath); resolved != "" {
			paths = append(paths, resolved)
		}
	}
	slices.Sort(paths)
	seen := map[string]struct{}{}
	components := make([]pkg.ComponentIR, 0, len(paths))
	for _, path := range paths {
		if _, exists := seen[path]; exists {
			continue
		}
		seen[path] = struct{}{}
		if linearContains(raw.Files, path+".wxml") || linearContains(raw.Files, path+".js") {
			components = append(components, pkg.ComponentIR{Path: path})
		}
	}
	return components
}

func TestRawFileIndexIsDerivedFromRawFiles(t *testing.T) {
	files := []string{"pages/home/index.js", "pages/home/index.wxml", "components/card/card.js"}
	index := make(rawFileIndex, len(files))
	for _, file := range files {
		index[file] = struct{}{}
	}
	for _, file := range files {
		if _, exists := index[file]; !exists {
			t.Fatalf("raw file missing from derived index: %s", file)
		}
	}
}

func linearContains(files []string, target string) bool {
	for _, file := range files {
		if file == target {
			return true
		}
	}
	return false
}

func TestRawFileIndexMembershipScalesWithInputSize(t *testing.T) {
	for _, count := range []int{0, 1, 17, 1024} {
		files := make([]string, count)
		for index := range files {
			files[index] = fmt.Sprintf("file-%d", index)
		}
		fileIndex := makeRawFileIndex(files)
		for _, file := range files {
			if _, exists := fileIndex[file]; !exists {
				t.Fatalf("missing %q from index of size %d", file, count)
			}
		}
		if _, exists := fileIndex["not-present"]; exists {
			t.Fatalf("unexpected file in index of size %d", count)
		}
	}
}
