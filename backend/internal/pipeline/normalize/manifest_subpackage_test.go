package normalize

import "testing"

func TestNormalizeManifestAttributesRootOnlySubPackages(t *testing.T) {
	raw := &RawArtifactSet{
		RootDir: "/tmp/pkg",
		AppJSON: map[string]interface{}{
			"pages": []interface{}{
				"pages/home/index",
				"packageA/pages/detail/index",
				"packageB/pages/list/index",
			},
			"subPackages": []interface{}{
				map[string]interface{}{"root": "packageA/pages/", "independent": true},
				map[string]interface{}{"root": "packageB/pages/"},
			},
		},
	}
	manifest, diagnostics, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.SubPackages) != 2 {
		t.Fatalf("subpackages = %#v", manifest.SubPackages)
	}
	if len(manifest.SubPackages[0].Pages) != 1 || manifest.SubPackages[0].Pages[0] != "detail/index" {
		t.Fatalf("packageA pages = %#v", manifest.SubPackages[0].Pages)
	}
	if len(manifest.SubPackages[1].Pages) != 1 || manifest.SubPackages[1].Pages[0] != "list/index" {
		t.Fatalf("packageB pages = %#v", manifest.SubPackages[1].Pages)
	}
	if len(manifest.Pages) != 3 || manifest.Pages[0] != "pages/home/index" || manifest.Pages[1] != "packageA/pages/detail/index" {
		t.Fatalf("full recovered pages = %#v", manifest.Pages)
	}
	if manifest.Confidence["subPackages"] != "inferred" {
		t.Fatalf("subpackage confidence = %q", manifest.Confidence["subPackages"])
	}
	if len(diagnostics) == 0 {
		t.Fatal("expected inference diagnostics")
	}
}

func TestNormalizeManifestWarnsForUnresolvedSubPackages(t *testing.T) {
	raw := &RawArtifactSet{
		RootDir: "/tmp/pkg",
		AppJSON: map[string]interface{}{
			"pages": []interface{}{"pages/home/index"},
			"subPackages": []interface{}{
				map[string]interface{}{"root": "missing/"},
			},
		},
	}
	manifest, diagnostics, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.SubPackages) != 1 || len(manifest.SubPackages[0].Pages) != 0 {
		t.Fatalf("subpackages = %#v", manifest.SubPackages)
	}
	found := false
	for _, diagnostic := range diagnostics {
		if diagnostic.Code == "manifest.subpackages.pages_missing" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing subpackage warning absent: %#v", diagnostics)
	}
}

func TestNormalizeManifestNormalizesAuthoritativeSubPackagePages(t *testing.T) {
	raw := &RawArtifactSet{RootDir: "/tmp/pkg", AppJSON: map[string]interface{}{
		"pages":       []interface{}{"pages/home/index", "packageA/pages/detail/index"},
		"subPackages": []interface{}{map[string]interface{}{"root": "packageA/pages/", "pages": []interface{}{"detail/index.js"}}},
	}}
	manifest, _, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.SubPackages[0].Pages) != 1 || manifest.SubPackages[0].Pages[0] != "detail/index" {
		t.Fatalf("normalized subpackage pages = %#v", manifest.SubPackages[0].Pages)
	}
}

func TestNormalizeManifestAssignsOverlappingRootsToMostSpecific(t *testing.T) {
	raw := &RawArtifactSet{RootDir: "/tmp/pkg", AppJSON: map[string]interface{}{
		"pages": []interface{}{"pkg/sub/detail"},
		"subPackages": []interface{}{
			map[string]interface{}{"root": "pkg/"},
			map[string]interface{}{"root": "pkg/sub/"},
		},
	}}
	manifest, _, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.SubPackages[0].Pages) != 0 || len(manifest.SubPackages[1].Pages) != 1 || manifest.SubPackages[1].Pages[0] != "detail" {
		t.Fatalf("overlapping roots = %#v", manifest.SubPackages)
	}
}

func TestNormalizeManifestTreatsAllEmptySubPackagePagesAsMissing(t *testing.T) {
	raw := &RawArtifactSet{RootDir: "/tmp/pkg", AppJSON: map[string]interface{}{
		"pages": []interface{}{"packageA/detail"},
		"subPackages": []interface{}{
			map[string]interface{}{"root": "packageA/", "pages": []interface{}{"", "  "}},
		},
	}}
	manifest, diagnostics, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.SubPackages[0].Pages) != 1 || manifest.SubPackages[0].Pages[0] != "detail" {
		t.Fatalf("empty authoritative pages were not inferred: %#v", manifest.SubPackages[0].Pages)
	}
	found := false
	for _, diagnostic := range diagnostics {
		if diagnostic.Code == "manifest.subpackages.pages_inferred" {
			found = true
		}
	}
	if !found {
		t.Fatalf("inference diagnostic absent: %#v", diagnostics)
	}
}

func TestNormalizeManifestWarnsForBlankSubPackageRoot(t *testing.T) {
	raw := &RawArtifactSet{RootDir: "/tmp/pkg", AppJSON: map[string]interface{}{
		"pages": []interface{}{"pages/home/index"},
		"subPackages": []interface{}{
			map[string]interface{}{"root": " / "},
		},
	}}
	_, diagnostics, err := NormalizeManifest(raw)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, diagnostic := range diagnostics {
		if diagnostic.Code == "manifest.subpackages.pages_missing" {
			found = true
		}
	}
	if !found {
		t.Fatalf("blank root warning absent: %#v", diagnostics)
	}
}
