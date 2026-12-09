package report

import (
	"reflect"
	"sort"
	"testing"

	"github.com/keepbuild/seewxapkg/internal/domain/task"
)

func TestReportsForExecutableAvailabilityContract(t *testing.T) {
	cases := []struct {
		name    string
		options task.RequestedOptions
		want    []string
	}{
		{
			name: "base",
			want: []string{"manifest-recovery-report", "package-profile", "recovery-report", "zip-manifest"},
		},
		{
			name:    "deep recovery",
			options: task.RequestedOptions{Decompile: true},
			want: []string{
				"js-recovery-report", "manifest-recovery-report", "package-profile",
				"recovery-report", "wxml-recovery-report", "wxss-recovery-report", "zip-manifest",
			},
		},
		{
			name:    "formatting only",
			options: task.RequestedOptions{Beautify: true},
			want:    []string{"format-report", "manifest-recovery-report", "package-profile", "recovery-report", "zip-manifest"},
		},
		{
			name:    "deep recovery and formatting",
			options: task.RequestedOptions{Decompile: true, Beautify: true},
			want: []string{
				"format-report", "js-recovery-report", "manifest-recovery-report",
				"package-profile", "recovery-report", "wxml-recovery-report",
				"wxss-recovery-report", "zip-manifest",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reports := ReportsFor(tc.options)
			got := make([]string, 0, len(reports))
			for name := range reports {
				got = append(got, name)
			}
			sort.Strings(got)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("reports = %#v, want %#v", got, tc.want)
			}
		})
	}
}

func TestReportCatalogNamesAndFilenamesAreUnique(t *testing.T) {
	names := make(map[string]bool)
	filenames := make(map[string]bool)
	for _, definition := range reportDefinitions {
		if names[definition.Name] || filenames[definition.Filename] {
			t.Fatalf("duplicate report definition: %#v", definition)
		}
		if definition.Filename != definition.Name+".json" {
			t.Fatalf("report filename contract changed: %#v", definition)
		}
		names[definition.Name] = true
		filenames[definition.Filename] = true
	}
	if len(ReportNames()) != len(reportDefinitions) {
		t.Fatal("report name catalog is incomplete")
	}
}

func TestAllReportsKeepsKnownReportsReadableRegardlessOfOptions(t *testing.T) {
	all := AllReports()
	if len(all) != 8 || all["format-report"] != "format-report.json" || all["js-recovery-report"] != "js-recovery-report.json" {
		t.Fatalf("unexpected known reports: %#v", all)
	}
	links := ReportsFor(task.RequestedOptions{})
	if _, ok := links["format-report"]; ok {
		t.Fatalf("conditionally available report leaked into base links: %#v", links)
	}
}

func TestAvailableLinksPreservesPublishedTaskReportShape(t *testing.T) {
	base := AvailableLinks("/r", task.RequestedOptions{})
	want := map[string]string{
		"recovery":    "/r",
		"manifest":    "/r?name=manifest-recovery-report",
		"zipManifest": "/r?name=zip-manifest",
	}
	if !reflect.DeepEqual(base, want) {
		t.Fatalf("base links = %#v, want %#v", base, want)
	}
	deep := AvailableLinks("/r", task.RequestedOptions{Decompile: true})
	wantDeep := map[string]string{
		"js":   "/r?name=js-recovery-report",
		"wxml": "/r?name=wxml-recovery-report",
		"wxss": "/r?name=wxss-recovery-report",
	}
	for key, want := range wantDeep {
		if deep[key] != want {
			t.Fatalf("%s link = %q, want %q", key, deep[key], want)
		}
	}
	if _, ok := deep["format"]; ok {
		t.Fatalf("format link leaked without beautify: %#v", deep)
	}
	if _, ok := deep["packageProfile"]; ok {
		t.Fatalf("package-profile is published by the DTO, not the link catalog: %#v", deep)
	}
}

func TestReportDefinitionsHaveUniqueRoutingMetadata(t *testing.T) {
	names := make(map[string]struct{}, len(reportDefinitions))
	filenames := make(map[string]struct{}, len(reportDefinitions))
	responseKeys := make(map[string]struct{})
	for _, definition := range reportDefinitions {
		if _, duplicate := names[definition.Name]; duplicate {
			t.Fatalf("duplicate name %q", definition.Name)
		}
		if _, duplicate := filenames[definition.Filename]; duplicate {
			t.Fatalf("duplicate filename %q", definition.Filename)
		}
		names[definition.Name] = struct{}{}
		filenames[definition.Filename] = struct{}{}
		if definition.ResponseKey != "" {
			if _, duplicate := responseKeys[definition.ResponseKey]; duplicate {
				t.Fatalf("duplicate response key %q", definition.ResponseKey)
			}
			responseKeys[definition.ResponseKey] = struct{}{}
			if definition.LinkPath != "" {
				if _, ok := AllReports()[definition.LinkPath]; !ok {
					t.Fatalf("link path %q for %q is not a known report", definition.LinkPath, definition.Name)
				}
			}
		}
	}
}
