package normalize

import (
	"fmt"
	"slices"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

const membershipBenchPages = 10000

var membershipBenchSink int

func BenchmarkPageFileMembershipLinear(b *testing.B) {
	raw, pages, manifest := membershipBenchmarkInput()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		count := 0
		for _, page := range pages {
			count += countPageFiles(raw.Files, page)
		}
		count += countComponentFiles(raw.Files, manifest)
		membershipBenchSink = count
	}
}

func BenchmarkPageFileMembershipIndexed(b *testing.B) {
	raw, pages, manifest := membershipBenchmarkInput()
	index := makeRawFileIndex(raw.Files)
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		count := 0
		for _, page := range pages {
			count += countPageFilesIndexed(index, page)
		}
		count += countComponentFilesIndexed(index, manifest)
		membershipBenchSink = count
	}
}

func BenchmarkPageFileMembershipIndexedIncludingBuild(b *testing.B) {
	raw, pages, manifest := membershipBenchmarkInput()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		index := makeRawFileIndex(raw.Files)
		count := 0
		for _, page := range pages {
			count += countPageFilesIndexed(index, page)
		}
		count += countComponentFilesIndexed(index, manifest)
		membershipBenchSink = count
	}
}

func BenchmarkManifestPageMembershipLinear(b *testing.B) {
	initial, candidates := manifestMembershipInput()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		pages := append([]string(nil), initial...)
		for _, candidate := range candidates {
			if !slices.Contains(pages, candidate) {
				pages = append(pages, candidate)
			}
		}
		membershipBenchSink = len(pages)
	}
}

func BenchmarkManifestPageMembershipIndexedIncludingBuild(b *testing.B) {
	initial, candidates := manifestMembershipInput()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		pages := append([]string(nil), initial...)
		seen := manifestPageSet(pages)
		manifest := pkg.ManifestIR{Pages: pages}
		for _, candidate := range candidates {
			appendManifestPage(&manifest, seen, candidate, nil)
		}
		membershipBenchSink = len(manifest.Pages)
	}
}

func membershipBenchmarkInput() (*RawArtifactSet, []string, pkg.ManifestIR) {
	files := make([]string, 0, membershipBenchPages*4)
	pages := make([]string, 0, membershipBenchPages)
	components := make(map[string]string, membershipBenchPages)
	for page := range membershipBenchPages {
		base := fmt.Sprintf("pages/p%05d/index", page)
		pages = append(pages, base)
		files = append(files, base+".js", base+".wxml", base+".json", base+".wxss")
		components[fmt.Sprintf("c%05d", page)] = fmt.Sprintf("/components/c%05d", page)
		files = append(files, fmt.Sprintf("components/c%05d/card.js", page))
	}
	return &RawArtifactSet{Files: files}, pages, pkg.ManifestIR{UsingComponents: components}
}

func manifestMembershipInput() ([]string, []string) {
	initial := make([]string, 0, 10000)
	candidates := make([]string, 0, 10000)
	for page := range 10000 {
		initial = append(initial, fmt.Sprintf("pages/a%05d", page))
		if page%2 == 0 {
			candidates = append(candidates, fmt.Sprintf("pages/a%05d", page))
		} else {
			candidates = append(candidates, fmt.Sprintf("pages/b%05d", page))
		}
	}
	return initial, candidates
}

func countPageFiles(files []string, page string) int {
	count := 0
	for _, ext := range []string{".json", ".js", ".wxss", ".wxml", ".html"} {
		if slices.Contains(files, page+ext) {
			count++
		}
	}
	return count
}

func countPageFilesIndexed(index rawFileIndex, page string) int {
	count := 0
	for _, ext := range []string{".json", ".js", ".wxss", ".wxml", ".html"} {
		if _, exists := index[page+ext]; exists {
			count++
		}
	}
	return count
}

func countComponentFiles(files []string, manifest pkg.ManifestIR) int {
	count := 0
	for _, component := range manifest.UsingComponents {
		base := resolveComponentPath("", component)
		if base != "" && (slices.Contains(files, base+".wxml") || slices.Contains(files, base+".js")) {
			count++
		}
	}
	return count
}

func countComponentFilesIndexed(index rawFileIndex, manifest pkg.ManifestIR) int {
	count := 0
	for _, component := range manifest.UsingComponents {
		base := resolveComponentPath("", component)
		if base != "" {
			_, hasWxml := index[base+".wxml"]
			_, hasJS := index[base+".js"]
			if hasWxml || hasJS {
				count++
			}
		}
	}
	return count
}
