package normalize

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime/pprof"
	"strings"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func BenchmarkNormalizeTenThousandPages(b *testing.B) {
	b.StopTimer()
	root := filepath.Join(os.TempDir(), fmt.Sprintf("normalize-bench-%d", os.Getpid()))
	if err := os.RemoveAll(root); err != nil {
		b.Fatal(err)
	}
	for page := range 10000 {
		pageDir := filepath.Join(root, "pages", fmt.Sprintf("p%04d", page))
		if err := os.MkdirAll(pageDir, 0700); err != nil {
			b.Fatal(err)
		}
		for name, content := range map[string]string{
			"index.js":   `Page({})`,
			"index.wxml": `<view/>`,
			"index.wxss": `.x{}`,
			"index.json": `{"navigationBarTitleText":"Page"}`,
		} {
			if err := os.WriteFile(filepath.Join(pageDir, name), []byte(content), 0600); err != nil {
				b.Fatal(err)
			}
		}
	}
	profile := &pkg.PackageProfile{}
	raw, err := collectRawArtifacts(root)
	if err != nil {
		b.Fatal(err)
	}
	if len(raw.Files) != 40_000 {
		b.Fatalf("benchmark fixture contains %d paths, want 40000", len(raw.Files))
	}
	fixturePackage, err := NormalizePackage(root, profile)
	if err != nil {
		b.Fatal(err)
	}
	if len(fixturePackage.Pages) != 10_000 {
		b.Fatalf("benchmark fixture normalized %d pages, want 10000", len(fixturePackage.Pages))
	}
	b.ResetTimer()
	b.StartTimer()
	pprof.Do(context.Background(), pprof.Labels("phase", "normalize"), func(context.Context) {
		for range b.N {
			if _, err := NormalizePackage(root, profile); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.StopTimer()
	if err := os.RemoveAll(root); err != nil {
		b.Fatal(err)
	}
}

func BenchmarkNormalizeTenThousandPagesAndComponents(b *testing.B) {
	b.StopTimer()
	root := filepath.Join(os.TempDir(), fmt.Sprintf("normalize-components-bench-%d", os.Getpid()))
	if err := os.RemoveAll(root); err != nil {
		b.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "pages"), 0700); err != nil {
		b.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "components"), 0700); err != nil {
		b.Fatal(err)
	}
	manifest := strings.Builder{}
	manifest.WriteString(`{"pages":[`)
	for page := range 10_000 {
		pagePath := fmt.Sprintf("pages/p%04d/index", page)
		componentPath := fmt.Sprintf("/components/c%04d/card", page)
		if page > 0 {
			manifest.WriteByte(',')
		}
		fmt.Fprintf(&manifest, `"%s"`, pagePath)
		pageDir := filepath.Join(root, filepath.Dir(pagePath))
		if err := os.MkdirAll(pageDir, 0700); err != nil {
			b.Fatal(err)
		}
		pageFiles := map[string]string{
			filepath.Join(pageDir, "index.json"): fmt.Sprintf(`{"usingComponents":{"card":"%s"}}`, componentPath),
			filepath.Join(pageDir, "index.js"):   `Page({})`,
			filepath.Join(pageDir, "index.wxml"): `<view/>`,
			filepath.Join(pageDir, "index.wxss"): `.x{}`,
		}
		for path, content := range pageFiles {
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				b.Fatal(err)
			}
		}
		componentDir := filepath.Join(root, "components", fmt.Sprintf("c%04d", page))
		if err := os.MkdirAll(componentDir, 0700); err != nil {
			b.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(componentDir, "card.js"), []byte(`Component({})`), 0600); err != nil {
			b.Fatal(err)
		}
	}
	manifest.WriteString(`],"usingComponents":{`)
	for page := range 10_000 {
		if page > 0 {
			manifest.WriteByte(',')
		}
		fmt.Fprintf(&manifest, `"c%04d":"/components/c%04d/card"`, page, page)
	}
	manifest.WriteString("}}")
	if err := os.WriteFile(filepath.Join(root, "app.json"), []byte(manifest.String()), 0600); err != nil {
		b.Fatal(err)
	}
	profile := &pkg.PackageProfile{}
	raw, err := collectRawArtifacts(root)
	if err != nil {
		b.Fatal(err)
	}
	if len(raw.Files) != 50_001 {
		b.Fatalf("fixture contains %d paths, want 50001", len(raw.Files))
	}
	fixture, err := NormalizePackage(root, profile)
	if err != nil {
		b.Fatal(err)
	}
	if len(fixture.Pages) != 10_000 || len(fixture.Components) != 10_000 {
		b.Fatalf("fixture normalized %d pages and %d components, want 10000 each", len(fixture.Pages), len(fixture.Components))
	}
	b.ResetTimer()
	b.StartTimer()
	pprof.Do(context.Background(), pprof.Labels("phase", "normalize-pages-components"), func(context.Context) {
		for range b.N {
			if _, err := NormalizePackage(root, profile); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.StopTimer()
	if err := os.RemoveAll(root); err != nil {
		b.Fatal(err)
	}
}
