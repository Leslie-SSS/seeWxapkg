package normalize

import (
	"reflect"
	"strings"
	"testing"

	pkg "github.com/keepbuild/seewxapkg/internal/domain/pkg"
)

func FuzzAppendManifestPageMatchesLinearReference(f *testing.F) {
	f.Add("pages/a/index", "pages/a/index", "pages/b/index", "runtime")
	f.Add("", "pages/a/index", "pages/a/index.html", "page-json-inferred")
	f.Add("components/card/index", "pages/a/index", "pages/a/index", "app.json")
	f.Fuzz(func(t *testing.T, initial, candidateA, candidateB, source string) {
		if len(initial)+len(candidateA)+len(candidateB)+len(source) > 2048 {
			t.Skip()
		}
		if source != "" && source != "app.json" && source != "app-config.json" && source != "app-service.js" && source != "page-json-inferred" {
			source = "runtime"
		}
		original := []string{}
		if initial != "" {
			original = strings.Split(initial, ",")
		}
		fast := &pkg.ManifestIR{Pages: append([]string(nil), original...), Sources: map[string]string{"pages": source}, Confidence: map[string]string{}}
		linear := &pkg.ManifestIR{Pages: append([]string(nil), original...), Sources: map[string]string{"pages": source}, Confidence: map[string]string{}}
		seen := manifestPageSet(fast.Pages)
		for _, page := range []string{candidateA, candidateB} {
			fastAdded := appendManifestPage(fast, seen, page, nil)
			linearAdded := !containsString(linear.Pages, page) && shouldAppendManifestPage(linear, page, nil)
			if linearAdded {
				linear.Pages = append(linear.Pages, page)
			}
			if fastAdded != linearAdded {
				t.Fatalf("add result differs for %q with pages %#v source %q", page, original, source)
			}
		}
		if !reflect.DeepEqual(fast.Pages, linear.Pages) {
			t.Fatalf("pages differ: indexed=%#v linear=%#v", fast.Pages, linear.Pages)
		}
		if !reflect.DeepEqual(fast.Sources, linear.Sources) || !reflect.DeepEqual(fast.Confidence, linear.Confidence) {
			t.Fatalf("metadata changed while de-duplicating: fast source=%v confidence=%v; linear source=%v confidence=%v", fast.Sources, fast.Confidence, linear.Sources, linear.Confidence)
		}
	})
}

func manifestPageSet(pages []string) map[string]struct{} {
	seen := make(map[string]struct{}, len(pages))
	for _, page := range pages {
		seen[page] = struct{}{}
	}
	return seen
}

func containsString(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}
